# Run with bin/rails runner in a fresh disposable broker test database.
abort unless Rails.env.test? && EnrolledSurface.count.zero?
require "tmpdir"
require "securerandom"

ENV["BROKER_ENCRYPTION_KEY"] = SecureRandom.hex(32)
surface = EnrolledSurface.create!(name: "exedev", compartment: "personal", provider: "exedev",
  kind: "elastic", tier: "elastic", os: "linux", arch: "amd64", runtimes: ["cloud"],
  features: [], workloads: ["sandbox"], optional_operations: [], credential: SecureRandom.hex(32))
Dir.mktmpdir do |dir|
  ENV["AP_BROKER_VERIFY_SOCKET"] = File.join(dir, "verify.sock")
  ENV["STATE_DIRECTORY"] = dir
  params = {surface: surface, operation: "create", operation_id: "op-123", sandbox_id: "demo"}
  old = SurfaceOperationCredentialService.seal!(**params)
  surface.update!(credential: SecureRandom.hex(32))
  fresh = SurfaceOperationCredentialService.seal!(**params)
  File.write(File.join(dir, "fixtures"), JSON.generate([fresh, old]), perm: 0o600)
  ActiveRecord::Base.connection_pool.disconnect!
  pid = fork { load File.expand_path("../broker/verify.rb", __dir__) }
  begin
    Timeout.timeout(5) { sleep 0.01 until File.socket?(ENV.fetch("AP_BROKER_VERIFY_SOCKET")) }
    system({"BROKER_ENCRYPTION_KEY" => nil}, "node", File.expand_path("broker.mjs", __dir__), exception: true)
  ensure
    Process.kill("TERM", pid)
    Process.wait(pid)
  end
end
