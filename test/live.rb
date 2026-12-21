# Run only in a disposable Agent Plane provisioner test container.
# Mount the test checkout at /opt/native and the service directory at
# /run/ap-native. Stage acme/demo.tar.gz, migrate a fresh test DB, then use:
# AP_EXE_LIVE=1 RAILS_ENV=test bundle exec ruby -Itest /opt/native/test/live.rb \
#   -i '/SandboxMcpService|signed_SandboxesController|live_provider/'
abort "Paid test requires AP_EXE_LIVE=1 and RAILS_ENV=test" unless ENV["AP_EXE_LIVE"] == "1" && ENV["RAILS_ENV"] == "test"
require "integration/surface_live_dispatch_and_reconciliation_test"

class SurfaceLiveDispatchAndReconciliationTest
  def build_real_plugin_binary(*)
    [nil, nil]
  end

  def exedev_surface_descriptor
    JSON.parse(File.read(File.expand_path("../surface.json", __dir__)))
  end

  def live_call(operation, id, **options)
    @adapter ||= ComputeSurfaceAdapter.new(ComputeSurface.from_h(exedev_surface_descriptor))
    @adapter.invoke!(operation: operation, params: {"sandbox_id" => id}.merge(options.stringify_keys))
  end

  test "live provider rotates identity through the provisioner lifecycle" do
    ComputeSurfaceRegistry.configure!([ComputeSurface.from_h(exedev_surface_descriptor)])
    id = SecureRandom.hex(16)
    original = SecureRandom.hex(16)
    live_call("create", id, runtime: "exedev", identity: original, expires_at: Time.now.to_i + 180)
    sb = ManagedSandbox.create!(sandbox_id: id, session_id: "live-life", mode: "interactive",
      status: "running", compute_surface: "exedev", endpoint_url: "sandbox://#{id}")
    %w[proof .agent-plane-identity .sandbox-token].each do |path|
      live_call("write_file", id, path: path, content: "fixture")
    end
    SandboxLifecycleService.suspend!(sb)
    assert_equal "stopped", live_call("state", id)["state"]
    assert_raises(ComputeSurfaceContract::StructuredError) { live_call("read_file", id, path: "proof") }
    assert_raises(ComputeSurfaceContract::StructuredError) { live_call("wake", id, identity: original) }
    SandboxLifecycleService.wake!(sb)
    assert_equal "running", live_call("state", id)["state"]
    assert_equal "fixture", live_call("read_file", id, path: "proof")["content"]
    result = live_call("exec_bounded", id, command: ["sh", "-c", "test ! -e .agent-plane-identity && test ! -e .sandbox-token"])
    assert_equal 0, result["exit_code"]
    SandboxLifecycleService.archive!(sb)
    assert_equal "missing", live_call("state", id)["state"]
  ensure
    live_call("terminate", id) if id
  end

  test "live provider applies signed HTTPS policy before the workload" do
    ComputeSurfaceRegistry.configure!([ComputeSurface.from_h(exedev_surface_descriptor)])
    id = SecureRandom.hex(16)
    now = Time.now.to_i
    grant = sign({"aud" => "exedev", "jti" => SecureRandom.hex(16), "sub" => id,
      "iat" => now, "exp" => now + 180, "repository" => "acme/demo", "cpus" => 1, "memory_mib" => 1024,
      "network" => {"mode" => "allowlist", "allow_hosts" => ["registry.npmjs.org"],
        "allow_patterns" => [], "allow_private" => [], "deny_cidrs" => []},
      "command" => "curl -fsS -o /dev/null https://registry.npmjs.org/node/latest && echo allowed"})
    post "/v1/sandboxes", params: JSON.generate({"lease" => grant}), headers: broker_json_headers
    assert_response :ok
    assert_equal 0, response.parsed_body["exit_code"]
    assert_equal "allowed\n", response.parsed_body["stdout"]
  ensure
    live_call("terminate", id) if id
  end

  test "live provider reclaims a VM at expiry without a provisioner request" do
    id = SecureRandom.hex(16)
    expiry = Time.now.to_i + 35
    live_call("create", id, runtime: "exedev", expires_at: expiry, resources: {})
    assert_equal "running", live_call("state", id)["state"]
    sleep [expiry - Time.now.to_f, 0].max
    deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + 25
    loop do
      break if live_call("state", id)["state"] == "missing"
      flunk "provider retained expired VM" if Process.clock_gettime(Process::CLOCK_MONOTONIC) >= deadline
      sleep 1
    end
  ensure
    live_call("terminate", id) if id
  end

  test "live provider bounds workload output and timeout and fences termination" do
    id = SecureRandom.hex(16)
    opts = {runtime: "exedev", resources: {cpus: 1, memory_mib: 2048}, expires_at: Time.now.to_i + 240}
    live_call("create", id, **opts)
    live_call("write_file", id, path: "nested/file", content: "café\n")
    assert_equal "café\n", live_call("read_file", id, path: "nested/file")["content"]
    live_call("suspend", id)
    assert_equal "stopped", live_call("state", id)["state"]
    live_call("wake", id, identity: id, expires_at: opts[:expires_at])
    assert_equal "running", live_call("state", id)["state"]
    r = live_call("exec_bounded", id, command: ["sh", "-c", "cat nested/file; exit 17"])
    assert_equal 17, r["exit_code"]
    assert_equal "café\n", r["stdout"]
    r = live_call("exec_bounded", id, command: ["sleep", "4"], timeout_ms: 500)
    assert r["timed_out"]
    assert_equal 124, r["exit_code"]
    r = live_call("exec_bounded", id, command: ["sh", "-c", "sleep 66; head -c 200000 /dev/zero | tr '\\0' x; echo ok"],
      timeout_ms: 90000, max_output_bytes: 262144)
    assert_equal 200003, r["stdout"].bytesize
    refute r["truncated"]
    live_call("terminate", id)
    assert_equal "missing", live_call("state", id)["state"]
    assert_raises(ComputeSurfaceContract::StructuredError) { live_call("create", id, **opts) }
  ensure
    live_call("terminate", id) if id
  end
end
