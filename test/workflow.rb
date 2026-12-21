# Run with -i /exe_workflow/ against a disposable patched provisioner.
abort unless ENV["AP_EXE_LIVE"] == "1" && ENV["RAILS_ENV"] == "test"
require "integration/sandbox_mcp_test"

class SandboxMcpTest
  include SignedLeaseFixture

  test "exe workflow live logs arrive before completion" do
    surface = ComputeSurface.from_h(JSON.parse(File.read("/native/surface.json")))
    ComputeSurfaceRegistry.configure!([surface])
    token = issue_token("repository" => "cadeljones/agent-plane-exedev", "runtime" => "exedev",
      "compute_surfaces" => ["exedev"])
    sb = call_tool("create_sandbox", {"command" => "echo READY; sleep 8; echo done"}, token: token).fetch("structuredContent")
    args = {"sandbox_id" => sb.fetch("sandbox_id"), "until" => "READY", "timeout_seconds" => 6}
    logs = call_tool("sandbox_logs", args, token: token).fetch("structuredContent")
    assert logs["matched"]
    assert_equal "running", logs["status"]
    assert_equal "READY\n", logs["output"]
    wait = call_tool("wait_sandbox", {"sandbox_ids" => [sb["sandbox_id"]], "timeout_seconds" => 20}, token: token)
    assert_equal "finished", wait["structuredContent"]["sandboxes"].first["status"]
  end

  test "exe workflow signed workspace resume clones paused disk and runs repository hooks" do
    configure("/tmp/unused-runtime")
    surface = ComputeSurface.from_h(JSON.parse(File.read("/native/surface.json")))
    ComputeSurfaceRegistry.configure!([surface])
    adapter = ComputeSurfaceAdapter.new(surface)
    ids = [SecureRandom.hex(16), SecureRandom.hex(16)]
    session = SecureRandom.hex(16)
    headers = {"Authorization" => "Bearer #{BROKER_TOKEN}", "Content-Type" => "application/json"}
    ids.each_with_index do |id, index|
      workspace = {"project" => "demo", "compartment" => "personal", "session_id" => session,
        "git" => {"author" => {"name" => "Test Author", "email" => "author@example.org"}},
        "id" => ids.first, "resume_from" => index.zero? ? nil : ids.first, "token_sha256" => "a" * 64}
      data = claims.except("command").merge("sub" => id, "aud" => "exedev", "jti" => SecureRandom.hex(16),
        "repository" => "demo", "workspace" => workspace, "exp" => Time.now.to_i + 240,
        "setup_script" => "mkdir .agents && echo 'echo awake >> proof' >.agents/resume")
      post "/v1/sandboxes", params: JSON.generate(lease: sign(data)), headers: headers
      assert_response :ok, response.body
      assert_equal "Test Author <author@example.org>", adapter.invoke!(operation: "exec_bounded",
        params: {"sandbox_id" => id, "command" => ["sh", "-c", 'printf "%s <%s>" "$GIT_AUTHOR_NAME" "$GIT_COMMITTER_EMAIL"']})["stdout"]
      assert_equal "awake\n" * (index + 1), adapter.invoke!(operation: "read_file",
        params: {"sandbox_id" => id, "path" => "proof"})["content"]
      adapter.invoke!(operation: "suspend", params: {"sandbox_id" => id}) if index.zero?
    end
  ensure
    ids&.each { |id| adapter.invoke!(operation: "terminate", params: {"sandbox_id" => id}) }
  end

  test "exe workflow child inherits unpublished edits but not parent identity" do
    surface = ComputeSurface.from_h(JSON.parse(File.read("/native/surface.json")))
    ComputeSurfaceRegistry.configure!([surface])
    token = issue_token("repository" => "cadeljones/agent-plane-exedev", "runtime" => "exedev",
      "compute_surfaces" => ["exedev"])
    tool = lambda do |name, args|
      response = call_tool(name, args, token: token)
      refute response["isError"], response["content"].inspect
      response.fetch("structuredContent")
    end
    parent = tool.call("create_sandbox", {"ref" => "main"}).fetch("sandbox_id")
    assert_equal 0, tool.call("exec", {"sandbox_id" => parent,
      "command" => "echo edit >README.md; echo extra >note; touch .sandbox-token"})["exit_code"]
    child = tool.call("create_sandbox", {"command" =>
      "test ! -e .sandbox-token && grep edit README.md && grep extra note && git rev-parse HEAD && echo child >note",
      "wait_seconds" => 20})
    assert_equal "finished", child["status"], ManagedSandbox.last&.output_log
    assert_equal "extra\n", tool.call("read_file", {"sandbox_id" => parent, "path" => "note"})["content"]
  end

  test "exe workflow authenticated Git services and binary artifacts" do
    surface = ComputeSurface.from_h(JSON.parse(File.read("/native/surface.json")))
    ComputeSurfaceRegistry.configure!([surface])
    token = issue_token("repository" => "cadeljones/agent-plane-exedev", "runtime" => "exedev",
      "compute_surfaces" => ["exedev"], "setup_script" => "echo prepared > setup-proof",
      "resume_script" => "curl -fsS http://127.0.0.1:8080/setup-proof | grep prepared",
      "network" => {"mode" => "allowlist", "allow_hosts" => ["registry.npmjs.org"],
        "allow_patterns" => [], "allow_private" => [], "deny_cidrs" => []})
    result = call_tool("create_sandbox", {
      "ref" => "main", "services" => [{"name" => "web", "command" => "python3 -m http.server 8080",
        "ready_cmd" => "curl -fsS http://127.0.0.1:8080/"}],
      "command" => <<~SH,
        set -eu
        git rev-parse HEAD
        test -z "$(git remote)"
        curl -fsS https://registry.npmjs.org/node/latest >/dev/null
        mkdir reports
        curl -fsS http://127.0.0.1:8080/setup-proof >reports/proof.txt
        git add reports/proof.txt
        git -c user.name=fixture -c user.email=test@example.org commit -m proof
        git format-patch -1 --stdout > reports/change.patch
        python3 -c 'open("reports/data.bin","wb").write(bytes(range(256))*2300)'
      SH
      "artifacts" => ["reports/*"], "wait_seconds" => 30
    }, token: token)
    refute result["isError"], result["content"].inspect
    sb = result.fetch("structuredContent")
    assert_equal "finished", sb["status"], ManagedSandbox.last&.output_log
    assert_equal "web", sb.fetch("running_services").first.fetch("name")
    assert_equal 3, sb.fetch("artifacts").length
    read = ->(path) { call_tool("read_sandbox_artifact", {"sandbox_id" => sb.fetch("sandbox_id"),
      "path" => "reports/#{path}"}, token: token).fetch("structuredContent").fetch("content") }
    assert_equal "prepared\n", read.call("proof.txt")
    assert_includes read.call("change.patch"), "+prepared"
    assert_equal Digest::SHA256.hexdigest((0..255).to_a.pack("C*") * 2300),
      Digest::SHA256.hexdigest(Base64.strict_decode64(read.call("data.bin")))
  end
end
