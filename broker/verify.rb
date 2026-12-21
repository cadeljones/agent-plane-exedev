# Run inside the trusted broker with bin/rails runner. Only a boolean result
# crosses the private socket; the broker retains the key and credential.
require "socket"
require "timeout"
require "json"
require "digest"

module SurfaceVerifier
  def self.valid?(request)
    envelope = request.fetch("envelope")
    return false unless envelope.is_a?(Hash) && envelope["v"] == 1 && envelope["alg"] == "AES-256-GCM"
    return false unless envelope["surface"] == "exedev" && envelope["provider"] == "exedev"
    id = request.fetch("sandbox_id")
    op = request.fetch("operation")
    return false unless SurfaceOperationCredentialService::VALID_OPERATIONS.include?(op)
    return false unless id.is_a?(String) && !id.empty?
    surface = EnrolledSurface.active.find_by!(name: "exedev", provider: "exedev")
    return false unless surface.credential_digest.present?
    return false if request["compartment"] && request["compartment"] != surface.compartment

    operation_id = request["operation_id"]
    if operation_id.nil?
      lease = if request["harness"]
        HarnessLease.find_by!(harness_id: id, runtime_id: surface.name, compartment: surface.compartment)
      else
        SandboxLease.find_by!(sandbox_id: id, runtime_id: surface.name, compartment: surface.compartment)
      end
      operation_id = lease.operation_id
    end
    return false unless operation_id.is_a?(String) && !operation_id.empty?
    now = Time.now.utc
    data = SurfaceOperationCredentialService.unseal!(envelope,
      expected_surface: surface.name, expected_operation: op,
      expected_operation_id: operation_id, expected_sandbox_id: id, now: now)
    return false unless %w[surface provider operation operation_id sandbox_id jti iat exp].all? { |key| data.fetch(key) == envelope.fetch(key) }
    return false unless data["iat"] <= now.to_i && (1..60).cover?(data["exp"] - data["iat"])
    ActiveSupport::SecurityUtils.secure_compare(Digest::SHA256.hexdigest(data.fetch("credential")), surface.credential_digest)
  end

  def self.serve(path)
    File.umask(0o077)
    server = UNIXServer.new(path)
    File.chmod(0o600, path)
    begin
      loop do
        socket = server.accept
        begin
          Timeout.timeout(3) do
            line = socket.gets(65_537)
            next unless line&.end_with?("\n") && line.bytesize <= 65_536
            request = JSON.parse(line, allow_duplicate_key: false, max_nesting: 4)
            ok = Rails.application.executor.wrap { valid?(request) }
            socket.write(ok ? "ok\n" : "invalid\n")
          end
        rescue StandardError
          # Closing without a reply denies the operation without logging secrets.
        ensure
          socket.close
        end
      end
    ensure
      server.close
      File.unlink(path) if File.socket?(path)
    end
  end
end

SurfaceVerifier.serve(ENV.fetch("AP_BROKER_VERIFY_SOCKET"))
