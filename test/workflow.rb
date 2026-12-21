# Run with -i /exe_workflow/ against a disposable patched provisioner.
abort unless ENV["AP_EXE_LIVE"] == "1" && ENV["RAILS_ENV"] == "test"
require "integration/sandbox_mcp_test"

class SandboxMcpTest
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
