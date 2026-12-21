# Run only in a disposable, network-disabled copy of the upstream provisioner.
require "digest"
require "base64"
require "openssl"
require "action_dispatch/testing/integration"

session = ActionDispatch::Integration::Session.new(Rails.application)
session.host! "localhost"
headers = {"Authorization" => "Bearer #{ENV.fetch("PROVISIONER_BROKER_TOKEN")}", "Content-Type" => "application/json"}
post = lambda do |path, params, expected = 200|
  session.post(path, params: JSON.generate(params), headers: headers)
  response = session.response
  raise "#{path}: HTTP #{response.status}, expected #{expected}" unless response.status == expected
  JSON.parse(response.body)
end
surface = ComputeSurfaceRegistry.default.find("exedev")
driver = JsonRpcSurfacePluginDriver.new(surface)
raise "capabilities" unless driver.capabilities["mandatory"].length == 6
placement = post.call("/v1/surfaces/place", {workload: "sandbox", runtime: "exedev"})
raise "wrong surface" unless placement["compute_surface"] == "exedev"
puts "PASS verified driver, capabilities and sandbox placement"

sandbox = SecureRandom.hex(16)
call = lambda do |op, **params|
  post.call("/v1/surfaces/exedev/operations/#{op}", {sandbox_id: sandbox, **params}).fetch("result")
end
begin
  created = call.call("create", runtime: "exedev", identity: "probe")
  raise unless created["state"] == "running"
  if ENV["TEST_LIVE"] == "1"
    result = call.call("exec_bounded", command: ["/bin/hostname"])
    raise "unexpected guest identity" unless result["stdout"].strip == created["vm_name"]
    puts "PASS independent hostname check: #{created['vm_name']}"
  end
  raise unless call.call("state")["state"] == "running"
  raise unless call.call("write_file", path: "demo/file", content: "hello")["bytes_written"] == 5
  raise unless call.call("read_file", path: "demo/file")["content"] == "hello"
  if ENV["TEST_LIVE"] == "1"
    raise unless call.call("suspend")["identity_bound"] == false
    raise unless call.call("state")["state"] == "stopped"
    raise unless call.call("wake",identity:"probe-next")["identity_bound"]
    raise unless call.call("read_file",path:"demo/file")["content"] == "hello"
    puts "PASS suspend, stopped state, wake with fresh binding and retained disk"
  end
  result = call.call("exec_bounded", command: ["/bin/echo", "hello"], max_output_bytes: 3)
  raise unless result["stdout"] == "hel" && result["truncated"] && !result["timed_out"]
  raise unless call.call("exec_bounded", command: ["/bin/sleep", "2"], timeout_ms: 50)["timed_out"]
ensure
  raise "cleanup" unless call.call("terminate")["state"] == "missing"
end
raise unless call.call("terminate")["already_absent"]
puts "PASS all six explicit plugin operations, including timeout, truncation and repeated termination"

# Only the exedev surface is registered. There is deliberately no runtime socket.
# Test real controller routing with a fresh, throwaway issuer and database.
key = OpenSSL::PKey.read(File.read("/fixture/signing.pem"))
encode = ->(bytes) { Base64.urlsafe_encode64(bytes, padding: false) }
[
  ["sandboxes", "JWT", {repository: "owner/repo", command: "echo probe", memory_mib: 2048}],
  ["harnesses", "ap-harness+jwt", {session_id: SecureRandom.hex(16), project: "owner/repo",
    compartment: "personal", harness: "pi", interface: "rpc", model_id: "provider/model",
    sandbox_id: nil, memory_mib: 1536, sealed: "a" * 112}]
].each do |endpoint, type, fields|
  now = Time.now.to_i
  claims = fields.merge(aud: ENV.fetch("PROVISIONER_RUNTIME_ID"), cpus: 1,
    iat: now - 1, exp: now + 60, sub: SecureRandom.hex(16), jti: SecureRandom.hex(16))
  input = [JSON.generate(alg: "EdDSA", typ: type), JSON.generate(claims)].map(&encode).join(".")
  lease = "#{input}.#{encode.call(key.sign(nil, input))}"
  result = post.call("/v1/#{endpoint}", {lease: lease}, 502)
  raise "unexpected failure" unless result["error"] == "runtime_unavailable"
  puts "OBSERVED /v1/#{endpoint}: 502 runtime_unavailable despite successful explicit surface calls"
end
