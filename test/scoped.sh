#!/usr/bin/env bash
# Use an isolated provider configured with the verifier socket below.
set -eu
cd "$(dirname "$0")/.."
: "${AP_EXE_LIVE:?Set AP_EXE_LIVE=1 for billable VMs}"
: "${AP_CHECKOUT:?Absolute path to scoped Agent Plane checkout}"
: "${AP_TEST_RUN:?Private test directory with provider.sock}"
[[ $AP_EXE_LIVE == 1 && -S $AP_TEST_RUN/provider.sock && ! -e $AP_TEST_RUN/broker.sock ]]
run() {
  docker run --rm -u "$(id -u):$(id -g)" -v "$AP_CHECKOUT:/repo" \
    -v "$AP_TEST_RUN:/run/ap-native" -v "$PWD:/native:ro" \
    -w "/repo/apps/$1" -e RAILS_ENV=test -e AP_EXE_LIVE=1 \
    -e BROKER_TEST_DB_PATH=/tmp/test.sqlite3 \
    -e AP_BROKER_VERIFY_SOCKET=/run/ap-native/broker.sock -e PROVISIONER_DATA_DIR=/tmp \
    "${@:2}"
}
mkfifo -m 600 "$AP_TEST_RUN/grants"
name="ap-fixture-verifier-$$"
trap 'docker stop -t 2 "$name" >/dev/null || true; rm -f "$AP_TEST_RUN"/{broker.sock,grants}' EXIT
run broker --name "$name" ap-native-broker-test sh -ec \
  'bin/rails db:migrate >/dev/null && exec bin/rails runner /native/test/seal.rb' &
run provisioner ap398-local-test sh -ec \
  'bin/rails db:migrate >/dev/null && bundle exec ruby -Itest /native/test/scoped.rb'
