abort unless ENV["AP_EXE_LIVE"] == "1" && ENV["RAILS_ENV"] == "test"
require "test_helper"
class Scoped < ActionDispatch::IntegrationTest
  include SignedLeaseFixture
  self.use_transactional_tests = false
  test "signed sealed snapshot" do
    configure("/tmp/no-runtime.sock")
    ComputeSurfaceRegistry.reset!
    headers = {"Authorization"=>"Bearer #{BROKER_TOKEN}", "Content-Type"=>"application/json"}
    post "/v1/surfaces", params: File.read("/native/surface.json"), headers:headers
    assert_response :created, response.body
    a = ComputeSurfaceAdapter.new(ComputeSurfaceRegistry.default.find("exedev"))
    ids = []
    grants = Timeout.timeout(30) { JSON.parse(File.read("/run/ap-native/grants")) }
    grants.each_with_index do |envelope,i|
      now = Time.now.to_i
      id = envelope.fetch("sandbox_id")
      ids << id
      claims = {"aud"=>"exedev","jti"=>envelope["operation_id"],"sub"=>id,
        "iat"=>now,"exp"=>now+300,"repository"=>"acme/demo","cpus"=>1,"memory_mib"=>2048,
        "snapshot"=>{"project"=>"demo","compartment"=>"personal","build"=>i==0}}
      if i==0
        claims["setup_script"]="echo first > proof"
      else
        claims["command"]="cat proof"
      end
      post "/v1/sandboxes", params: JSON.generate(lease:sign(claims),sealed_operation_credential:envelope),headers:headers
      assert_response :ok
      if i==0
        ids << response.parsed_body.fetch("snapshot_id")
      else
        assert_equal "first\n",response.parsed_body["stdout"]
      end
    end
  ensure
    ids&.reverse_each { |id| a.invoke!(operation:"terminate",params:{"sandbox_id"=>id}) }
  end
end
