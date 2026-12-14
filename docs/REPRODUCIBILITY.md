# Reproducing and comparing builds

## Managed low-data measurements

Run after building the browser with Chromium, Playwright and ws available.
The browser harness uses a local TLS peer, public fixture keys and synthetic
pages. The native comparison uses 448-byte requests with a 512-byte allowance.

```sh
cargo test --locked --release --manifest-path servers/Cargo.toml --bin tlsn-verifier-server compare_setup_and_full_upload -- --ignored --nocapture
node scripts/test-prepared-proof.mjs --proxy --slow
node scripts/test-prepared-proof.mjs --proxy --slow --chunithm
node scripts/test-prepared-proof.mjs --proxy --slow --combined
```

The Proxy-TLS browser runs include setup, a shared 50 kbps upload, 500 kbps
download, 400 ms each way and pauses of 8, 12 and 10 seconds on open sockets.
Counts exclude WebSocket framing, launcher assets, private scanning and callback
delivery. The setup column in the browser script counts work done before the
timer starts. All proxy preprocessing falls inside the timed online count.

| Browser fixture | Uploaded bytes | Downloaded bytes | Elapsed |
| --- | ---: | ---: | ---: |
| maimai, three proofs | 1,748,261 | 5,142,436 | 432 s |
| CHUNITHM, three proofs | 1,821,339 | 5,271,401 | 446 s |
| maimai, two proofs | 1,179,880 | 3,546,746 | 303 s |

The native run measured 75,326,007 bytes for original MPC, 57,059,159 for
CompactV2 and 1,733,015 for Proxy-TLS. At 6,250 bytes/s the upload alone takes
about 201, 152 and 4.6 minutes respectively. Network timing and message
boundaries can change byte counts slightly. An original MPC comparison timed
out once before the proxy trials. The full repeat passed. These synthetic
measurements do not establish live account success or origin reachability.

## Build procedure

1. Check out an exact Git commit and inspect NOTICE.md and UPSTREAM.json.
2. Use the pinned Node/npm/Rust/nightly/wasm-pack/Binaryen versions from README.
   Run `npm ci --ignore-scripts` and Cargo builds with `--locked`. WASM's script
   uses wasm-pack 0.15.1 without its implicit optimizer, then runs the pinned
   npm-locked Binaryen 132 `wasm-opt -O2 --reorder-functions-by-name --strip-debug`
   pass explicitly.
3. `npm run build:deps && npm test && npm run typecheck && npm run test:verifier`.
4. `bash scripts/reproduce-web.sh` produces two complete web builds and compares
   sorted per-file SHA-256 hashes under gitignored `artifacts/`. The final WASM
   crate is cleaned between builds so the comparison recompiles and links it.
5. `node scripts/checksums.mjs` prints the final browser artifact manifest. Compare
   it with a separately built, reviewed commit and with the exact served files.

The Dockerfile builds WASM and verifier from source, then packages the page in a
non-root container. Every base image is pinned by digest. npm dependencies use
integrity hashes; Cargo Git dependencies resolve to full revisions in lockfiles.
No generated WASM/native binary from the prototype is checked in.

The WASM build remaps checkout, Cargo and Rustup paths to canonical prefixes;
otherwise compiler location/panic strings embed machine-specific directories.
The canonical container supplies Debian Clang; a native host using another
Clang version can still produce different compiled C code. Use the pinned
container when comparing across machines.

This is source/build reproducibility, not a promise that every container layer or
native APK is bit-identical across every host. Debian package installation,
platform/system libraries, archive/signing timestamps, Android tooling, native
signing keys and CPU architecture can affect those outputs. CI verifies repeated
browser asset hashes in one controlled build environment; independent cross-host
reproduction is a further check. The release manifest identifies the exact source
commit and tool versions. A checksum file from the same host does not itself prove
that host is trustworthy.

`vendor/tlsn/PATCHES.diff` can be applied to the stated upstream commit, and
`vendor/tlsn/UPSTREAM.json` records before/after SHA-256 hashes for modified/new
files. Modifications cover transport capacity/shutdown, diagnostic errors,
blinded-cookie proof binding, private HTTPS WASM, and WASM bindings/dependencies.

## Browser size and recovery

Run these checks after the web build. Use a local Chromium executable or omit
`CHROMIUM_PATH` when the matching Playwright browser is installed.

```sh
node scripts/check-browser-size.mjs
CHROMIUM_PATH=/usr/bin/chromium node scripts/test-browser-startup.mjs
```

The size check counts one copy of the browser HTML, scripts, stylesheet and
all Wasm parts. It verifies the compressed files against the originals, checks
each part against its SHA-256 digest and validates the assembled module.
The CI limits are 1.5 MB for Brotli, 1.7 MB for gzip and 128 KiB for any
one compressed Wasm part. The launcher, API calls, headers, retries and proof
traffic are separate from this cold download.

The startup test serves the built page on loopback. It fails the first loader
request, corrupts one part and cuts another transfer in half. It checks that
the browser recovers, starts the Wasm workers and reaches the first login relay
request. The test closes the relay immediately. It uses no game account. A
second load must fetch only the HTML again among static assets. The unthrottled
run also exhausts automatic retries and exercises the manual retry button.

Two isolated web builds using Wasm `bb7e413d9afdc52b` and the maimai-only
cookie change produced identical files, including `prover.worker-BX634XwL.js`.
The static download totaled 1,382,698 bytes with Brotli and 1,569,407 with gzip.
With the limits below, Chromium reached the first login relay request after
251.7 seconds, including browser launch. The simulated failures brought the
cold transfer to 1,426,572 bytes. Reopening the page in the same browser
context added 4,838 static bytes and reached the relay 22.5 seconds later.
The unthrottled test also passed, including the manual retry.

The separate maimai hotfix release used `prover.worker-BA-167Vd.js` and
Wasm `974cf4e4734f49a7`. Its active assets totaled 1,448,633 bytes with
Brotli and 1,650,630 with gzip, calculated from the release files. These
figures exclude the previous entry and worker retained for older tabs.

On Linux with a user systemd session, the following wrapper limits the entire
Chromium process tree to 5% of one CPU, including dedicated workers. The
per-command D-Bus setting keeps Chromium from moving its main process to
a separate desktop scope. Check the browser and its children in the same
cgroup with `cpu.max` set to `2500 50000`. This is a stress test. It cannot
predict a specific phone's CPU speed or memory limits.
The test server shares 50,000 bits/s across asset responses and adds 800 ms
before each HTTP response. The rate limit does not apply to the proof sockets.

```sh
(
  set -eu
  wrapper=$(mktemp)
  trap 'rm -f "$wrapper"' EXIT
  cat > "$wrapper" <<'SH'
#!/bin/sh
exec systemd-run --user --scope --quiet -p CPUQuota=5% -p CPUQuotaPeriodSec=50ms env DBUS_SESSION_BUS_ADDRESS=unix:path=/dev/null /usr/bin/chromium "$@"
SH
  chmod +x "$wrapper"
  CHROMIUM_PATH="$wrapper" BROWSER_TEST_BPS=50000 BROWSER_TEST_LATENCY_MS=800 \
    node scripts/test-browser-startup.mjs
)
```

## Separate proof measurements

The local synthetic proof benchmark used a 2,304-byte request allowance, a
65,536-byte response allowance, deferred decryption, zero online application
bytes and the TLSNotary `Latency` setting. It repeated one 173-byte fixture
request with a 6,144-byte response body three times. A native verifier checked
the server identity, disclosed bytes and hidden cookie commitment ranges.
Under the Chromium quota above, the three proofs took 205, 184 and 192 seconds
on loopback. Their combined browser-to-verifier payload was 128,972,151 bytes.
The fixture does not exercise live sign-in, game data, scoring or callback
delivery. The startup commands above only measure loading.

The following local runs held the synthetic request and response constant and
varied the request allowance. All three passed the native verifier's checks.
The allowance controls how much work the phone prepares for each proof.
The last column assumes continuous upload at 50,000 bits/s with no overhead.

| Request allowance | Setup upload | Full upload per proof | Upload time per proof |
| ---: | ---: | ---: | ---: |
| 512 B | 24,288,008 B | 24,592,135 B | 65.6 min |
| 768 B | 26,916,740 B | 27,218,959 B | 72.6 min |
| 1,024 B | 29,544,982 B | 29,847,095 B | 79.6 min |

In a separate request-sizing check, a synthetic 128-character user ID with
32 characters of `_t` and 1,560 of `friendCodeList` gave a 2,304-byte allowance.
For maimai proofs, omitting those two metadata cookies reduced the synthetic
allowance to 768 bytes for each endpoint. Sign-in, browsing and CHUNITHM keep
the full cookie jar. All three proofs commit to the same complete Cookie header
sent with those proof requests. Actual sizes depend on the login.

Separately, the incident team reports one private real-account maimai run
passed all three proofs and callback with a 512-byte allowance on each request.
It uploaded 75.45 MB, down from 133.95 MB before omitting the metadata cookies.
This was a single maimai run. It does not establish the same cookie behavior on
CHUNITHM or different accounts.

In a separate accepted run, setup accounted for 42,687,588 of 42,989,743
upload bytes. Streaming Zstd level 3 with 366 flush boundaries reduced that
upload to 42,295,788 bytes (1.6% saved). Compression was measured offline on
synthetic traffic and is absent from the client. Never record real user traffic
for this measurement.

At a 512-byte allowance, a repeat run uploaded 24,288,022 bytes during setup
alone (98.8% of the proof). Streaming Zstd level 3 with 219 flush boundaries
reduced 24,592,135 bytes to 24,312,367 bytes. That saves 1.14%, about 45 seconds
at 50 kbps, leaving 64.8 minutes of upload for one proof.

A 50 kbps uplink can carry at most 11,250,000 bytes in a 30-minute ticket
before framing, stalls or any other work. The three 2,304-byte fixture proofs
would take 5 hours 44 minutes to upload. The reported 75.45 MB private maimai run
would take about 3 hours 21 minutes. Fitting that run into the ticket requires
at least an 85% reduction, before network overhead or retransmissions. The
browser startup test and loopback proof test do not establish end-to-end 2G
verification.

## Compact MPC measurements on December 14, 2026

The local browser registers an upper bound for the original GET. Authenticated
registrations of 512 or 768 bytes can advertise compact settings on the same
control connection. An older peer keeps its existing record limits. A peer with
`compactMpcV1` can use four sent records and three online received records,
zero online application bytes and deferred decryption. The TLS protocol has a
separate byte allowance. A compact maimai GET uses a shorter mobile User-Agent
and omits Accept if that reduces the bucket, leaving 64 bytes of headroom.
CHUNITHM retains its friend list and 32 bytes of headroom. Any request still
needing more than 512 bytes uses the default record counts.

The browser selects `CompactV2` only when both capability flags are true and
the loaded Wasm supports it. The verifier constrains that mode to 384 or 512
bytes with the exact compact settings. Registration limits still apply. See
[the protocol changes](../vendor/TLSN-PATCHES.md) for the GHASH and SHA-256
optimizations. These are changes to this fork and need independent review.

### Native comparison

Run from the repository root with the pinned toolchains and cached dependencies.
On Linux, replace CPU 2 with an available CPU. The three measured trials used
one CPU for the test process and all its threads. This controls concurrency and
does not emulate a particular phone. Earlier experiments with unrestricted
parallelism intermittently stalled during setup, including with original settings.

```sh
export CARGO_PROFILE_TEST_OPT_LEVEL=2 CARGO_PROFILE_TEST_DEBUG=0
cargo test --offline --locked --manifest-path vendor/tlsn/Cargo.toml \
  -p tlsn-mpc-tls -p tlsn-hmac-sha256 --lib
cargo test --offline --locked --manifest-path servers/Cargo.toml \
  --bin tlsn-verifier-server --no-run
for run in 1 2 3
do
  taskset --cpu-list 2 cargo test --offline --locked --manifest-path servers/Cargo.toml \
    --bin tlsn-verifier-server tests::mpc_upload:: \
    -- --ignored --nocapture --test-threads=1 --skip browser_peer
done
```

All 96 proofs and three setup probes passed. Three repeats with nine CPUs
available also passed. The earlier intermittent stalls remain unexplained.
Each row gives the median of three single-CPU synthetic maimai runs in decimal
MB. The counters measure the TLSNotary session in both directions.
Setup is sampled when the prover commitment returns. Outgoing
totals include setup. These exclude website assets, game relay traffic,
WebSocket and network headers. The data is synthetic, including the TLS
identity, cookie and page bodies of 8,192, 18,000 and 30,000 bytes.

| Profile | Proofs | Request allowance per proof | Setup sent | Total sent | Total received |
| --- | ---: | ---: | ---: | ---: | ---: |
| Original | 3 | 512 | 73.85 | 75.33 | 12.66 |
| Compact | 3 | 512 | 66.14 | 67.60 | 11.20 |
| Short | 3 | 384 | 62.19 | 63.38 | 11.20 |
| BoundedShort | 3 | 384 | 55.98 | 57.12 | 4.94 |
| V2 | 3 | 512 | 54.63 | 57.06 | 4.96 |
| V2Short | 3 | 384 | 50.66 | 52.81 | 4.87 |
| Short, shared setup | 1 | 1,152 | 28.62 | 29.44 | 3.84 |
| BoundedShort, shared setup | 1 | 1,152 | 26.60 | 27.40 | 1.80 |
| V2Short, shared setup | 1 | 1,152 | 24.82 | 25.96 | 1.80 |
| SharedBudget, one margin | 1 | 960 | 22.84 | 23.98 | 2.27 |
| SharedExact, no margin | 1 | 867 | 21.67 | 22.81 | 2.26 |
| OriginBudget, one margin | 1 | 704 | 20.19 | 21.19 | 1.77 |
| OriginExact, no margin | 1 | 624 | 19.02 | 20.02 | 1.76 |

The compact comparison uses a 448-byte GET. The short comparison uses 287,
270 and 300 bytes for separate GETs. Both versions prove the same fields.
The test checks server identity, every disclosed byte and hidden interval,
the blinded SHA-256 commitments and the three native field parsers. The shared
case sends all GETs before reading. It uses known fixture boundaries and checks
rejection of incomplete framing and mismatched commitments. Real game support
for pipelining is unknown. The managed service requires a separate admission
for each role, and the callback requires three distinct proof IDs. The shared
case stays entirely in test code.

The first two combined requests use keep-alive, adding ten bytes in total
for a combined 867 bytes. SharedBudget adds 64 bytes once and rounds up to
960 bytes. SharedExact also reduces the record limits from 4/3 to 3/2, leaves
no headroom and reveals the exact request length during negotiation. It is
an aggressive test case. Neither profile is accepted by the managed service.

OriginBudget and OriginExact send just the path and query in the request
line. They omit User-Agent and use HTTP/1.1 persistence for the first two
requests. Host, Cookie, Accept-Encoding, the session ID on every request
and the final Connection close remain. The fields and disclosure checks are
unchanged. The 624-byte transcript is specific to the fixture host and
cookie. The two runs use the same padding and record rules as SharedBudget
and SharedExact respectively. Both are test-only. The managed parser also
requires absolute HTTPS targets. Real deployment would require authenticating
the target against the TLS identity and Host, disambiguating all response
boundaries and changing the three-part admission and callback contract.

At 50,000 bits/s even OriginExact takes at least 53.4 minutes to upload.
A single 600-second window allows 3.75 MB and the entire 30-minute ticket
allows 11.25 MB. The largest separate V2Short proof needs at least 236 kbps.
Under the same deadline OriginExact needs 267 kbps, OriginBudget needs
283 kbps and SharedExact needs 305 kbps. These figures omit overhead and
processing time.

The separate setup probe negotiates CompactV2 with just one outgoing byte,
3/2 records, zero online application bytes and a 65,536-byte receive limit.
It stops after preprocessing without a game connection or proof. The median
upload was 12,739,172 bytes, nearly 34 minutes at 50 kbps. This measures the
cost of one particular implementation even when there is no room for a GET.
It establishes no lower bound on other MPC protocols.

### Browser preparation experiment

The test uses the locally packaged Wasm, the real browser transport, disclosure
selectors and native field parsers. The game fixture writes in 1,000-byte pieces.
The proof relay reassembles TLS records and yields between them to avoid stalls
observed with coalesced reads. Login traffic and the MPC channel keep their
existing stream adapters. The browser UI also watches movement of proof
bytes in either direction during setup, the request and disclosure. The
165-second stall check resets on traffic without recording page sizes.
Ticket expiry and the server's active and idle limits remain in force.

```sh
CHROMIUM_PATH=/usr/bin/chromium taskset --cpu-list 4,5 node scripts/test-prepared-proof.mjs --sizes
(
  set -eu
  wrapper=$(mktemp)
  trap 'rm -f "$wrapper"' EXIT
  cat > "$wrapper" <<'SH'
#!/bin/sh
exec systemd-run --user --scope --quiet -p CPUQuota=5% -p CPUQuotaPeriodSec=50ms env DBUS_SESSION_BUS_ADDRESS=unix:path=/dev/null /usr/bin/chromium "$@"
SH
  chmod +x "$wrapper"
  CHROMIUM_PATH="$wrapper" taskset --cpu-list 4,5 node scripts/test-prepared-proof.mjs --slow
)
```

Use available CPU numbers and a user systemd session for the CPU limit.
Append `--chunithm` to either command for the CHUNITHM fixture, which uses a
512-byte allowance. It includes a synthetic friend list in the private cookie,
an image-based rating and a score split across HTTP chunks. The account,
rating and score requests occupy 480, 461 and 477 bytes on the fixture host.
The test starts three loopback verifier processes and holds three fresh
one-use sessions open. It issues a new synthetic session ID only when all
setups have completed.
Each proof authenticates the ID, uses the same private cookie and blinder, and
has to finish before the next one starts. The driver checks the returned
commitments against the browser's independent SHA-256 calculation.

With `--slow` the setup runs over unthrottled loopback. Only after setup, the
WebSocket bridge shares 50,000 bits/s per direction across game and proof data
and delays each direction by 400 ms. It pauses transmission at 45, 150 and 265
seconds for 8, 12 and 10 seconds respectively. This models pauses on intact
connections. The test checks each 600-second proof budget and the 1,800-second
overall budget. It omits real sign-in, the managed service's single proof slot,
the 120-second idle policy, real ticket issuance, callback and reconnection.

Both games passed with Wasm `69e55597072780ce`. These timings use the reruns
where the main browser process and its children all shared the 5% CPU limit.
Earlier trials allowed the main browser process to leave the worker quota.
The fast stage includes worker initialization and three setups on loopback.
The timed stage includes the synthetic game relay.

| Game | Fast stage | Setup up / down, bytes | Timed up / down, bytes | Timed stage | Largest sampled Wasm memory |
| --- | ---: | ---: | ---: | ---: | ---: |
| maimai | 163.499 s | 50,658,280 / 3,410,785 | 2,191,698 / 2,491,927 | 882.549 s | 233,373,696 B |
| CHUNITHM | 172.049 s | 54,626,206 / 3,436,159 | 2,562,028 / 2,623,216 | 970.201 s | 240,320,512 B |

Account, rating and play took 243.559, 317.656 and 321.308 seconds in maimai.
CHUNITHM took 283.559, 349.861 and 336.736 seconds. Memory samples cover Wasm
linear memory only. The browser runtime and workers need additional memory.

The test bridge queues messages after Chromium hands them off. This tests
latency and throughput without reproducing a radio's socket backpressure.
Total upload was 52.85 MB for maimai and 57.19 MB for CHUNITHM. At 50 kbps
setup alone would take 135.1 and 145.7 minutes respectively, before overhead.
Production requires a signed ticket before setup, admits one
active proof at a time and cannot hold three idle peers for this duration.
Using prepared sessions would require a separate resource limit and admission
policy, a safe way to resume after disconnection and one-time consumption.

### Setup traffic by operation

The optional `--sizes` flag counts the bytes in each outbound multiplexed stream
up to the start of the timed phase. It reports the size histogram and framing
overhead for each synthetic connection. These counts exclude the frame headers
from each stream and include them once in the total. Check that every
`partial` flag is false before interpreting complete stream sizes.

The maimai trial recorded 50,658,280 setup bytes. All three proofs
showed the same large streams. Classifying by stream size gives the following
estimates for the current pinned circuits. The histogram itself has no labels.

| Operation | Streams per proof | Upload across three proofs | Share of setup |
| --- | --- | ---: | ---: |
| TLS key derivation using SHA-256 | 4 × 725,700 B and 12 × 582,200 B | 29,667,600 B | 58.6% |
| AES and key expansion | 37 × 164,000 B and 2 × 41,000 B | 18,450,000 B | 36.4% |
| Other setup, including tables and framing | Remaining streams and headers | 2,540,680 B | 5.0% |

The 512-byte CHUNITHM allowance produced 45 streams of 164,000 bytes per
proof. The same estimate gives 29,667,600 bytes for key derivation, 22,386,000
for AES and 2,572,606 for the other setup work.

### Zstd on CompactV2

Run the fast command three times per game with `--zstd`. This optional Node
experiment keeps only synthetic uploads in memory, compresses each proof
separately after verification and checks byte-for-byte decompression. The
streaming comparison flushes after every WebSocket message. The whole-stream
comparison compresses each complete upload at once, which would delay
interactive messages. Both use level 3 and exclude the separate game relay.
These measurements exclude compression CPU time on the phone.

| Median across three runs | Original bytes | Whole stream | Streaming | Streaming reduction |
| --- | ---: | ---: | ---: | ---: |
| maimai | 52,845,097 | 52,303,889 | 52,192,446 | 1.24% |
| CHUNITHM | 57,182,764 | 56,578,433 | 56,427,292 | 1.32% |

At 50 kbps, streaming saves about 104 and 121 seconds respectively. The
browser bundle includes no Zstd encoder.

### Browser startup

The final browser package uses Wasm `d6e5b543566b8adb`. The build encodes nearby
circuit inputs relative to the gate output and verifies the full decoded
circuits against the upstream serialization. Binaryen reorders functions
before stripping names. The packager starts at 296 KiB and reduces each
piece by 16 KiB until both encodings fit the 128 KiB retry limit. These
changes affect download size. The MPC exchange is unchanged.

| Browser package | Wasm parts | Brotli bytes | Gzip bytes | Largest compressed part | Cold | Reload |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `69e55597072780ce` | 16 | 1,388,773 | 1,576,547 | 114,757 | 251.4 s | 12.5 s |
| `d6e5b543566b8adb` | 12 | 1,272,763 | 1,457,024 | 128,287 | 236.7 s | 15.2 s |

Each timing is a single separate startup trial with the 5% quota and the
50 kbps limit above. Both recovered from the injected failures. Counting
retries, the final test transferred 1,323,579 bytes before the first login
relay request, then 5,030 more on reload. The largest compressed retry grew
by 13,530 bytes. Two independent rebuilds matched the local package byte for
byte. Both games also passed full synthetic browser proofs on fast loopback
with the final package.
