abort "Use test/hosted.sh stack" unless ENV["AP_EXE_LIVE"] == "1"
require "openssl"
require "securerandom"
require "json"
require "fileutils"
require "socket"
require "timeout"
require "open3"
require "base64"
require_relative "gateway"
include TestGateway
STDOUT.sync = true
File.umask(0077)
root = "/run/ap-native"
Dir.chdir(root)
abort "Requires isolated sockets" unless (Dir.children(root) - ["provider.sock"]).empty?
operator = OpenSSL::PKey.generate_key("ED25519")
lease = OpenSSL::PKey.generate_key("ED25519")
repo = "cadeljones/agent-plane-exedev"
token, broker, dispatcher = Array.new(3) { SecureRandom.hex(32) }
File.write("operator-private.pem", operator.private_to_pem)
File.write("operator.pem", operator.public_to_pem)
File.write("signer.pem", lease.private_to_pem)
File.write("operator.token", token)
File.write("host.key", SecureRandom.hex(32))
File.write("lease.pub", lease.public_to_pem)
File.write("client.json", JSON.generate(dispatcher_url:"unix://#{root}/dispatcher.sock",broker_id:"audit",project:repo,
  repository:repo,compartment:"personal",policy_revision:"r1",models:{pi:"fixture"}))
desc = JSON.parse(File.read("/native/surface.json"))
desc["operations"] << "place_harness"
desc["workloads"] << "harness"
desc["metadata"]["signed_harness"] = true
desc["metadata"]["async_commands"] = true
@pids = []
def start(app, settings)
  dir="/repo/apps/#{app}"
  env={"RAILS_ENV"=>"production","SECRET_KEY_BASE"=>SecureRandom.hex(32),"AP_CATALOG_BIN"=>"/tools/ap-catalog",
    "HOME"=>"/tmp"}.merge(settings)
  log="#{Dir.pwd}/#{app}.log"
  ok=system(env,"bundle","exec","bin/rails","db:migrate",chdir:dir,out:log,err:log)
  raise "#{app} migration failed" unless ok
  sock="#{Dir.pwd}/#{app}.sock"
  args=app=="provisioner" ? ["-b","tcp://127.0.0.1:39222"] : []
  @pids << Process.spawn(env,"bundle","exec","puma","-C","-","-t","3:8","-b","unix://#{sock}",*args,
    chdir:dir,out:[log,"a"],err:[log,"a"])
  Timeout.timeout(20) {sleep 0.1 until File.socket?(sock)}
  puts "#{app} ready"
end
begin
  start("provisioner",{"PROVISIONER_DATA_DIR"=>root,"PROVISIONER_RUNTIME_ID"=>"local",
    "PROVISIONER_BROKER_TOKEN"=>broker,"PROVISIONER_RUNTIME_TOKEN"=>SecureRandom.hex(32),
    "PROVISIONER_LEASE_PUBLIC_KEY_FILE"=>"#{root}/lease.pub","PROVISIONER_RUNTIME_SOCKET"=>"#{root}/unused.sock",
    "PROVISIONER_PUBLIC_URL"=>"http://127.0.0.1:39222","PROVISIONER_COMPUTE_SURFACES"=>JSON.generate([desc])})
  start("broker",{"BROKER_DB_PATH"=>"#{root}/broker.sqlite3","BROKER_ID"=>"audit","BROKER_PROJECT"=>repo,
    "BROKER_COMPARTMENT"=>"personal","BROKER_REPOSITORY"=>repo,"BROKER_POLICY_REVISION"=>"r1",
    "BROKER_OPERATOR_PUBLIC_KEY_FILE"=>"#{root}/operator.pem","BROKER_LEASE_PRIVATE_KEY_FILE"=>"#{root}/signer.pem",
    "BROKER_DISPATCHER_TOKEN"=>dispatcher,"BROKER_PROVISIONER_TOKEN"=>broker,"BROKER_RUNTIME_ID"=>"exedev",
    "BROKER_PROVISIONER_URL"=>"unix://#{root}/provisioner.sock","BROKER_MAX_CPUS"=>"4",
    "BROKER_MAX_MEMORY_MIB"=>"4096","BROKER_MAX_LEASE_SECONDS"=>"3600","BROKER_HOST_KEY_FILE"=>"#{root}/host.key",
    "BROKER_PI_MODEL"=>"fixture","BROKER_SANDBOX_CAPABILITY_SECRET"=>SecureRandom.hex(32)})
  Dir.mkdir("dispatch")
  start("dispatcher",{"DISPATCHER_DATA_DIR"=>"#{root}/dispatch","DISPATCHER_OPERATOR_TOKEN"=>token,
    "DISPATCHER_OPERATOR_PUBLIC_KEY_FILE"=>"#{root}/operator.pem","DISPATCHER_BROKER_TOKEN"=>dispatcher,
    "DISPATCHER_BROKER_ID"=>"audit","DISPATCHER_BROKER_URL"=>"unix://#{root}/broker.sock",
    "DISPATCHER_PROJECT"=>repo,"DISPATCHER_COMPARTMENT"=>"personal","DISPATCHER_REPOSITORY"=>repo,
    "DISPATCHER_POLICY_REVISION"=>"r1","DISPATCHER_PANE_SOCKET"=>"#{root}/provisioner.sock",
    "DISPATCHER_HARNESS_HOST"=>"exedev","DISPATCHER_SANDBOX_RUNTIME"=>"exedev","DISPATCHER_COMPUTE_SURFACE"=>"exedev"})
  cmd=["/tools/ap","--home",root]
  if ENV["SKIP_RUN"] != "1"
    out,err,status=Open3.capture3(*cmd,"run","--github",repo,"--","sleep 31; git rev-parse HEAD")
    puts "run: #{status.exitstatus} #{out[0,80]} #{err[0,140]}"
    raise "run" unless status.success? && out.match?(/[a-f0-9]{40}/)
  end
  gateway = UNIXServer.new("#{root}/model.sock")
  Open3.popen3(*cmd,"new","--github",repo,"--harness","pi","--interface","rpc") do |stdin,stdout,stderr,wait|
    begin
      Timeout.timeout(110) do
        session = stderr.gets[/[0-9a-f]{32}/]
        id = stderr.gets[/[0-9a-f]{32}/]
        secret = Base64.urlsafe_encode64(lease.sign(nil,"ap-model-v1:#{session}:#{id}"),padding:false)
        worker = Thread.new { model(gateway,id,secret,nil,file:"README.md",expected:"Native exe.dev compute surface") }
        stdin.puts JSON.generate(type:"prompt",message:"Read README.md")
        while line=stdout.gets
          data=JSON.parse(line)
          puts data["type"] if %w[tool_execution_start tool_execution_end agent_end].include?(data["type"])
          if data["type"]=="agent_end" && line.include?("REPLY_#{id}")
            worker.value
            puts "Demand workspace read verified"
            @received = true
            break
          end
        end
      end
    ensure
      stdin.close
      Process.kill("TERM",wait.pid) if wait.alive?
      puts "new: #{stderr.read[0,180]}"
    end
  end
  raise "Pi failed" unless @received
ensure
  @pids.reverse_each { |pid| Process.kill("TERM",pid) rescue nil }
  @pids.each { |pid| Process.wait(pid) rescue nil }
end
