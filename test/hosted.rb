abort unless ENV["AP_EXE_LIVE"] == "1" && ENV["RAILS_ENV"] == "test"
require "test_helper"
require "support/harness_lease_fixture"
require "puma"
require "timeout"
require "net/http"
require "open3"

class HostedTest < ActionDispatch::IntegrationTest
  include SignedLeaseFixture
  include HarnessLeaseFixture
  self.use_transactional_tests = false
  ROOT = "/run/ap-native"
  def b64(value)
    Base64.urlsafe_encode64(value, padding: false)
  end

  require_relative "gateway"
  include TestGateway

  test "signed native harness with a separate sandbox and session restoration" do
    harness = ENV.fetch("AP_TEST_HARNESS", "pi")
    mode, done, model_id = {"pi"=>["rpc","agent_end","fixture"], "claude"=>["stream-json","result","claude-sonnet-4-5"],
      "codex"=>["rpc","turn.completed","gpt-5.4"]}.fetch(harness)
    configure("/tmp/absent.sock")
    desc = JSON.parse(File.read("/native/surface.json"))
    desc["operations"] << "place_harness"
    desc["workloads"] << "harness"
    desc["metadata"]["signed_harness"] = true
    surface = ComputeSurface.from_h(desc)
    ComputeSurfaceRegistry.configure!([surface])
    api = ComputeSurfaceAdapter.new(surface)
    key = SecureRandom.random_bytes(32)
    gateway = UNIXServer.new("#{ROOT}/model.sock")
    File.write("#{ROOT}/host.key", key.unpack1("H*"))
    File.write("#{ROOT}/lease.pub", SIGNING_KEY.public_to_pem)
    server = Puma::Server.new(Rails.application)
    server.add_tcp_listener("127.0.0.1", URI(ENV.fetch("PROVISIONER_PUBLIC_URL")).port)
    server.run
    session = SecureRandom.hex(16)
    workspace_token = b64(SecureRandom.random_bytes(64))
    sandbox = SecureRandom.hex(16)
    headers = {"Authorization"=>"Bearer #{BROKER_TOKEN}", "Content-Type"=>"application/json"}
    api.invoke!(operation: "create", params: {"sandbox_id" => sandbox, "session_id" => session,
      "project" => "demo", "compartment" => "personal", "workspace_binding" => Digest::SHA256.hexdigest(workspace_token)})
    api.invoke!(operation: "write_file", params: {"sandbox_id" => sandbox, "path" => "README", "content" => "from-worker"})
    previous = nil
    inference = ENV["AP_LOCAL_INFERENCE"] == "1"
    (inference ? 1 : 2).times do |i|
      id = SecureRandom.hex(16)
      pane = b64(SIGNING_KEY.sign(nil, "ap-pane-v1:#{session}:#{id}"))
      secret = b64(SecureRandom.random_bytes(64))
      identity = {generation: i + 1, model_token: secret, pane_token: pane, tool_token: b64(SecureRandom.random_bytes(64)),
        handoff_key: b64(SecureRandom.random_bytes(64)), workspace_token: workspace_token}
      external = i == 1 && harness == "pi"
      expected = "from-worker"
      if external
        token = "ap_mcp_#{SecureRandom.hex(32)}"
        expected = SecureRandom.hex(12)
        identity[:mcp_tokens] = {docs: token}
        docs = UNIXServer.new("#{ROOT}/mcp.sock")
        service = Thread.new { mcp(docs, token, expected) }
      end
      cipher = OpenSSL::Cipher.new("aes-256-gcm").encrypt
      cipher.key = key
      iv = cipher.random_iv
      cipher.auth_data = "ap-harness-v1:exedev:#{id}"
      sealed = b64(iv + cipher.update(JSON.generate(identity)) + cipher.final + cipher.auth_tag(16))
      grant = harness_claims.merge("aud" => "exedev", "sub" => id, "session_id" => session, "project" => "demo",
        "jti" => SecureRandom.hex(16), "model_id" => model_id, "sandbox_id" => sandbox, "sealed" => sealed,
        "exp" => Time.now.to_i + 150, "interface" => mode, "harness" => harness)
      post "/v1/harnesses", params: JSON.generate(lease: sign_harness(grant)), headers: headers
      assert_response :ok, response.body
      assert_equal "running", response.parsed_body["status"]
      thread = Thread.new { model(gateway, id, secret, previous, harness: harness, external: external, expected: expected) }
      prompt = inference ? "What is 2 plus 2? Answer directly without tools." : "Read README"
      Timeout.timeout(90) do
        env = {"AP_HARNESS" => harness, "AP_INTERFACE" => mode, "AP_HARNESS_ID" => id,
          "AP_PANE_TOKEN" => pane, "AP_PANE_URL" => ENV.fetch("PROVISIONER_PUBLIC_URL")}
        output, _, status = Open3.capture3(env, "ruby", "../dispatcher/bin/ap-pane-bridge",
          stdin_data: JSON.generate(prompt: prompt))
        assert status.success?
        assert output.include?(done), output[-350..] || output
        assert thread.join(4), "No model request"
        reply = thread.value
        service.value if external
        assert output.include?(inference ? JSON.generate(reply)[1...-1] : "REPLY_#{id}")
      end
      previous = "REPLY_#{id}"
      post "/v1/harnesses/#{id}/suspend", headers: headers,
        params: JSON.generate(lease: sign(suspend_claims.merge("aud"=>"exedev","sub"=>id), header: {alg:"EdDSA",typ:"ap-harness-suspend+jwt"}))
      assert_response :ok, response.body
    ensure
      service&.kill
      docs&.close
      thread&.kill
      api.invoke!(operation: "terminate", params: {"sandbox_id" => id}) if id
    end
  ensure
    api&.invoke!(operation: "terminate", params: {"sandbox_id" => sandbox}) if sandbox
    server&.stop(true)
    gateway&.close
  end
end
