// deploy.sh against stand-ins for wrangler and hmob: what it uploads, what it
// hands to hmob, and that the credential never shows up where it must not.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "deploy.sh");

// wrangler: records argv, keeps the uploaded secret, prints a workers.dev address.
const FAKE_WRANGLER = `#!/usr/bin/env bash
set -eu
S="$FAKE_STATE"
printf '%s\\n' "$*" >> "$S/argv.log"
case "$1 \${2:-}" in
  "secret list")
    if [ "\${FAKE_LIST_FAIL:-}" = auth ]; then echo "You are not authenticated. Please run wrangler login." >&2; exit 1; fi
    if [ "\${FAKE_LIST_FAIL:-}" = garbage ]; then echo "Something went wrong (not a list)"; exit 0; fi
    # The text wrangler 4 prints for a Worker that does not exist yet.
    if [ ! -e "$S/deployed" ]; then echo "✘ [ERROR] Worker \\"$4\\" not found." >&2; echo "  If this is a new Worker, run 'wrangler deploy' first to create it." >&2; exit 1; fi
    if [ -e "$S/secret.json" ]; then echo '[{"name":"RELAY_TOKEN","type":"secret_text"}]'; else echo '[]'; fi ;;
  "deploy --name")
    name="$3"; shift 3
    while [ $# -gt 0 ]; do
      case "$1" in
        --secrets-file) cp "$2" "$S/secret.json"; echo "$2" > "$S/secrets-path"; shift 2 ;;
        # Without a terminal the real wrangler takes over a conflicting domain unasked.
        --domain) [ -t 1 ] || { echo "deployed --domain without a terminal" >&2; exit 9; }; shift 2 ;;
        *) shift ;;
      esac
    done
    touch "$S/deployed"
    echo "Uploaded $name (1.00 sec)"
    echo "Deployed $name triggers (0.30 sec)"
    [ -n "\${FAKE_NO_URL:-}" ] || echo "  https://$name.example-sub.workers.dev"
    echo "Current Version ID: 00000000-0000-0000-0000-000000000000" ;;
  # A declined confirmation: nothing deleted, and still exit 0.
  "delete --name") [ -n "\${FAKE_DELETE_DECLINE:-}" ] && exit 0; rm -f "$S/deployed" "$S/secret.json"; echo "Successfully deleted $3" ;;
  *) echo "unexpected wrangler call: $*" >&2; exit 9 ;;
esac
`;

// hmob: \`relay configure\` stores the url and the token from the environment.
const FAKE_HMOB = `#!/usr/bin/env bash
set -eu
S="$FAKE_STATE"
printf 'hmob %s\\n' "$*" >> "$S/argv.log"
case "$1 $2" in
  "relay configure")
    url="$4"
    token="\${HMOB_RELAY_TOKEN:-$(cat "$S/hmob-token" 2>/dev/null || true)}"
    [ -n "$token" ] || { echo "pass --token or set HMOB_RELAY_TOKEN" >&2; exit 2; }
    printf '%s' "$url" > "$S/hmob-url"; printf '%s' "$token" > "$S/hmob-token"
    echo "relay configured: $url" ;;
  "relay status")
    echo "relay url:   $(cat "$S/hmob-url" 2>/dev/null || echo '(not configured)')"
    echo "relay token: set" ;;
  *) exit 9 ;;
esac
`;

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "hmob-relay-deploy-"));
  const wrangler = join(dir, "wrangler");
  const hmob = join(dir, "hmob");
  writeFileSync(wrangler, FAKE_WRANGLER);
  writeFileSync(hmob, FAKE_HMOB);
  chmodSync(wrangler, 0o755);
  chmodSync(hmob, 0o755);
  // `tty`: on a pseudo-terminal, as a person runs it (util-linux script).
  // `bash`: extra options for bash itself, such as -x.
  const run = (args, extra = {}, { tty = false, bash = [] } = {}) => {
    const env = { PATH: process.env.PATH, HOME: dir, FAKE_STATE: dir, WRANGLER: wrangler, HMOB: hmob, ...extra };
    const argv = ["bash", ...bash, SCRIPT, ...args];
    const quoted = argv.map((a) => `'${a.replaceAll("'", "'\\''")}'`).join(" ");
    const r = tty
      ? spawnSync("script", ["-qefc", quoted, "/dev/null"], { env, encoding: "utf8", input: "" })
      : spawnSync(argv[0], argv.slice(1), { env, encoding: "utf8" });
    return { code: r.status, out: r.stdout + r.stderr };
  };
  const read = (name) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : "");
  const uploaded = () => JSON.parse(read("secret.json")).RELAY_TOKEN;
  return { dir, run, read, uploaded, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("a first deployment generates a credential and hands it to hmob, nowhere else", () => {
  const f = fixture();
  try {
    const r = f.run([]);
    assert.equal(r.code, 0, r.out);
    const token = f.uploaded();
    assert.match(token, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(f.read("hmob-url"), "wss://hmob-relay.example-sub.workers.dev");
    assert.equal(f.read("hmob-token"), token);
    assert.ok(!f.read("argv.log").includes(token), "the credential appeared in a command line");
    assert.ok(!r.out.includes(token), "the credential was printed");
    assert.ok(!existsSync(f.read("secrets-path").trim()), "the secrets file was left behind");
  } finally {
    f.cleanup();
  }
});

test("a later deployment keeps the credential and the host configuration", () => {
  const f = fixture();
  try {
    assert.equal(f.run([]).code, 0);
    const token = f.uploaded();
    const r = f.run([]);
    assert.equal(r.code, 0, r.out);
    const deploys = f.read("argv.log").split("\n").filter((l) => l.startsWith("deploy"));
    assert.equal(deploys.length, 2);
    assert.ok(!deploys[1].includes("--secrets-file"), "a code update re-uploaded the credential");
    assert.equal(f.uploaded(), token);
    assert.equal(f.read("hmob-token"), token);
    assert.equal(f.read("argv.log").split("\n").filter((l) => l.startsWith("hmob relay configure")).length, 1);
  } finally {
    f.cleanup();
  }
});

test("--rotate issues a new credential and tells the user to re-pair", () => {
  const f = fixture();
  try {
    assert.equal(f.run([]).code, 0);
    const before = f.uploaded();
    const r = f.run(["--rotate"]);
    assert.equal(r.code, 0, r.out);
    assert.notEqual(f.uploaded(), before);
    assert.equal(f.read("hmob-token"), f.uploaded());
    assert.match(r.out, /hmob install-service --relay/);
    assert.match(r.out, /pair every phone again with hmob add/);
  } finally {
    f.cleanup();
  }
});

test("a deployment points to hmob add as the next step", () => {
  const f = fixture();
  try {
    const r = f.run([]);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /hmob add "My phone"/);
    assert.doesNotMatch(r.out, /hmob pair/);
  } finally {
    f.cleanup();
  }
});

test("a failure to read the secrets stops before anything is deployed", () => {
  const f = fixture();
  try {
    const r = f.run([], { FAKE_LIST_FAIL: "auth" });
    assert.equal(r.code, 1);
    assert.match(r.out, /wrangler login/);
    assert.ok(!f.read("argv.log").includes("deploy"), "deployed after a failed secret check");
  } finally {
    f.cleanup();
  }
});

test("a secret list it cannot read stops the deploy instead of replacing the credential", () => {
  const f = fixture();
  try {
    assert.equal(f.run([]).code, 0);
    const token = f.uploaded();
    const r = f.run([], { FAKE_LIST_FAIL: "garbage" });
    assert.equal(r.code, 1, r.out);
    assert.equal(f.read("argv.log").split("\n").filter((l) => l.startsWith("deploy")).length, 1);
    assert.equal(f.uploaded(), token);
  } finally {
    f.cleanup();
  }
});

test("a missing hmob is found out before anything is deployed", () => {
  const f = fixture();
  try {
    const r = f.run([], { HMOB: join(f.dir, "no-such-hmob") });
    assert.equal(r.code, 1);
    assert.match(r.out, /no hmob found/);
    assert.ok(!f.read("argv.log").includes("deploy"), "deployed without an hmob to configure");
  } finally {
    f.cleanup();
  }
});

test("a deploy whose output names no address says so", () => {
  const f = fixture();
  try {
    const r = f.run([], { FAKE_NO_URL: "1" });
    assert.equal(r.code, 1);
    assert.match(r.out, /could not find the workers\.dev address/);
  } finally {
    f.cleanup();
  }
});

test("bash -x does not print the credential", () => {
  const f = fixture();
  try {
    const r = f.run([], {}, { bash: ["-x"] });
    assert.equal(r.code, 0, r.out);
    assert.ok(!r.out.includes(f.uploaded()), "the credential was traced");
  } finally {
    f.cleanup();
  }
});

test("a host set up for another relay is not silently given the wrong credential", () => {
  const f = fixture();
  try {
    assert.equal(f.run([]).code, 0);
    writeFileSync(join(f.dir, "hmob-url"), "wss://other-relay.example.com/p");
    const r = f.run([]);
    assert.equal(r.code, 1);
    assert.match(r.out, /--rotate/);
    assert.equal(f.read("hmob-url"), "wss://other-relay.example.com/p");
  } finally {
    f.cleanup();
  }
});

test("--location places the relay, and bad options are refused before any call", () => {
  const f = fixture();
  try {
    assert.equal(f.run(["--location", "apac"]).code, 0);
    assert.match(f.read("argv.log"), /--var LOCATION_HINT:apac/);
    for (const args of [["--location", "mars"], ["--name", "Bad_Name"], ["--bogus"]]) {
      const before = f.read("argv.log");
      assert.equal(f.run(args).code, 2, args.join(" "));
      assert.equal(f.read("argv.log"), before);
    }
  } finally {
    f.cleanup();
  }
});

test("--domain serves the relay at a custom hostname and configures hmob for it", () => {
  const f = fixture();
  try {
    const r = f.run(["--domain", "relay.example.com"], {}, { tty: true });
    assert.equal(r.code, 0, r.out);
    assert.match(f.read("argv.log"), /^deploy --name hmob-relay --domain relay\.example\.com /m);
    assert.equal(f.read("hmob-url"), "wss://relay.example.com");
    // Same domain again: a code update that leaves the host alone.
    assert.equal(f.run(["--domain", "relay.example.com"], {}, { tty: true }).code, 0);
    // Forgetting --domain is caught, with the fix in the message.
    const forgot = f.run([]);
    assert.equal(forgot.code, 1);
    assert.match(forgot.out, /pass --domain relay\.example\.com again/);
    assert.equal(f.read("hmob-url"), "wss://relay.example.com");
  } finally {
    f.cleanup();
  }
});

test("--domain refuses to run without a terminal, where wrangler would take over a domain unasked", () => {
  const f = fixture();
  try {
    const r = f.run(["--domain", "relay.example.com"]);
    assert.equal(r.code, 2);
    assert.match(r.out, /needs an interactive terminal/);
    assert.equal(f.read("argv.log"), "");
  } finally {
    f.cleanup();
  }
});

test("--domain refuses anything but a plain hostname", () => {
  const f = fixture();
  try {
    for (const domain of ["https://relay.example.com", "relay.example.com/p", "relay.example.com:443", "Relay.Example.com", "localhost", "-x.example.com"]) {
      assert.equal(f.run(["--domain", domain], {}, { tty: true }).code, 2, domain);
    }
    assert.equal(f.read("argv.log"), "");
  } finally {
    f.cleanup();
  }
});

test("--skip-hmob deploys without touching hmob", () => {
  const f = fixture();
  try {
    const r = f.run(["--skip-hmob", "--name", "my-relay"]);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /wss:\/\/my-relay\.example-sub\.workers\.dev/);
    assert.equal(f.read("hmob-url"), "");
  } finally {
    f.cleanup();
  }
});

test("--delete removes the Worker", () => {
  const f = fixture();
  try {
    assert.equal(f.run([]).code, 0);
    const r = f.run(["--delete"]);
    assert.equal(r.code, 0, r.out);
    assert.match(f.read("argv.log"), /^delete --name hmob-relay$/m);
  } finally {
    f.cleanup();
  }
});

test("--delete does not report success when the deletion was declined", () => {
  const f = fixture();
  try {
    assert.equal(f.run([]).code, 0);
    const r = f.run(["--delete"], { FAKE_DELETE_DECLINE: "1" });
    assert.equal(r.code, 1);
    assert.match(r.out, /was not deleted/);
  } finally {
    f.cleanup();
  }
});
