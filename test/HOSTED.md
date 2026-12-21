# Paid harness verification

Use a disposable Linux controller. These tests create billable VMs and run
real repository and launcher code. Run one at a time. Keep the cloned
template and controller separate from production.

Use the main README to prepare a paused template. Build a Ruby image with
the provisioner, broker and dispatcher bundles installed, and build `ap`
and `ap-catalog` for that image's libc. The checkout must support signed
grant forwarding, workspace binding and authenticated dispatcher frames;
unmodified `7dd95d0` does not.

```sh
export AP_EXE_LIVE=1
export AP_CHECKOUT=/absolute/path/to/disposable/agent-plane
export AP_TOOLS=/absolute/path/to/cli-binaries
export AP_TEST_IMAGE=ap-stack
export AP_HOST_TEMPLATE=/absolute/path/to/template.json
export AP_TEST_CREDENTIAL=/absolute/path/to/exe.token
bash test/hosted.sh stack
bash test/hosted.sh hosted
AP_TEST_HARNESS=claude bash test/hosted.sh hosted
AP_TEST_HARNESS=codex bash test/hosted.sh hosted
```

`stack` uses a fresh production CLI home, keys, databases and Unix sockets.
It checks `ap run`, then launches Pi with `ap new`, signs a demand request
and verifies a separate worker's README reaches a scripted model endpoint.
`hosted` uses the real pane bridge and two generations, with signed fixture
leases and scripted model protocols. It checks the previous reply appears
in the next generation's model request. `AP_LOCAL_INFERENCE=1` replaces Pi's scripted exchange with a single
real inference against a local OpenAI-compatible model named `fixture` at
`127.0.0.1:39300`. The local model must support streaming chat completions.

For startup-only checks use `AP_TEST_TOKEN="$AP_TEST_CREDENTIAL" node
test/probe.mjs pi:rpc pi:tui claude:stream-json claude:tui codex:rpc
codex:stream-json codex:tui agy:rpc agy:stream-json agy:tui`. This matrix
does not establish model compatibility. Check inventory after failure and
retire the paused template separately.
