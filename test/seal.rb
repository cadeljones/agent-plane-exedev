abort unless Rails.env.test? && EnrolledSurface.count.zero?
ENV["BROKER_ENCRYPTION_KEY"] = SecureRandom.hex(32)
surface = EnrolledSurface.create!(name: "exedev", compartment: "personal", provider: "exedev",
  kind: "elastic", tier: "elastic", os: "linux", arch: "amd64", runtimes: ["cloud"],
  features: [], workloads: ["sandbox"], optional_operations: ["snapshot"], credential: SecureRandom.hex(32))
envelopes = 2.times.map do
  SurfaceOperationCredentialService.seal!(surface: surface, operation: "create",
    operation_id: SecureRandom.hex(16), sandbox_id: SecureRandom.hex(16), ttl_seconds: 60)
end
File.write("/run/ap-native/grants", JSON.generate(envelopes), perm: 0600)
load "/native/broker/verify.rb"
