# Reproducing and comparing builds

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
    --bin tlsn-verifier-server tests::mpc_upload::compare_setup_and_full_upload \
    -- --ignored --nocapture --test-threads=1
done
```

In the original December 14 comparison, all 96 proofs passed. Three separate
setup probes and three repeats with nine CPUs available also passed.
The earlier intermittent stalls remain unexplained.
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
The 30-minute ticket allows 11.25 MB. The older snapshot also imposed a
600-second limit per proof, giving 3.75 MB. That extra cap no longer applies
to managed compute at `4cbee29`. Each proof can use the remaining ticket
time, subject to a 300-second inactivity limit. These figures omit protocol
overhead and processing time.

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

In advance mode with `--slow`, setup runs over unthrottled loopback.
After setup, the WebSocket bridge shares 50,000 bits/s per direction across
game and proof data and delays each direction by 400 ms. It pauses transmission at 45, 150 and 265
seconds for 8, 12 and 10 seconds respectively. This models pauses on intact
connections. These historical runs used the 600-second proof deadline in the
snapshot and a shared 1,800-second ticket. Pass `--ten-minute` to reproduce
those limits. The default now uses just the shared ticket. The harness skips
real sign-in, managed admission and idle enforcement, ticket issuance and
callback. The separate disconnect experiment is described below.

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
Managed verification requires a signed ticket before setup. The browser
submits the three roles in sequence. The managed service has no reservation
for three idle peers before ticket issuance.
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

## CompactV3 measurements on December 15, 2026

The first measurements use `117ec3e`. The tighter request and reconnect
experiments below use the same circuits and Wasm with an updated harness.
The browser and the native test peer must agree on the experimental circuits
and check batch size. The managed verifier rejects CompactV3. See the
[protocol review notes](../vendor/TLSN-PATCHES.md) before considering any
rollout. No game accounts, production tickets or live callbacks are needed.

### Reproduce the experiments

Use the pinned toolchains and the dependencies from the build steps above.
The native benchmark below runs 28 full proofs and three setup probes per
iteration. Choose available CPUs on Linux. The browser runs need a locally
installed Chromium and the Playwright and ws packages used by the fixture.

```sh
export CARGO_PROFILE_TEST_OPT_LEVEL=2 CARGO_PROFILE_TEST_DEBUG=0
cargo test --offline --locked --manifest-path vendor/tlsn/Cargo.toml \
  -p tlsn-mpc-tls -p tlsn-hmac-sha256 -p tlsn-cipher --features experimental-mpc-v3 --lib
for run in 1 2 3
do
  taskset --cpu-list 2-6 cargo test --offline --locked --manifest-path servers/Cargo.toml \
    --bin tlsn-verifier-server -- --ignored compare_combined_chunithm compare_compact_v3 \
    compare_combined_tight setup_only --nocapture --test-threads=1
done
node --test scripts/setup-stream-sizes.test.mjs scripts/fixture-*.test.mjs
EXPERIMENTAL_MPC_V3=1 bash scripts/reproduce-web.sh
node scripts/check-browser-size.mjs
export CHROMIUM_PATH=/usr/bin/chromium
for game in '' --chunithm
do
  for profile in --original '' --v3
  do
    taskset --cpu-list 2,3 node scripts/test-prepared-proof.mjs --serial --sizes --zstd $game $profile
  done
  for option in '' --no-user-agent
  do
    taskset --cpu-list 2,3 node scripts/test-prepared-proof.mjs --serial --sizes --zstd --v3 --tight $game $option
  done
done
# Restore the default build and check its size and constructor guards.
unset EXPERIMENTAL_MPC_V3
bash scripts/reproduce-web.sh
node scripts/check-browser-size.mjs
```

For the CPU test, use the 5% Chromium wrapper above with `--serial --v3`
while the experimental package is built. The optional `--single-core`
flag sets the fixture worker's reported concurrency and Rayon pool to one.
It does not enforce a CPU time limit. With `--serial` the timer starts
before setup and the browser holds one prover at a time. Omitting it keeps
all three setups outside the timer as in the December 14 experiment.

### Where the upload goes

One serial Chromium run per game and profile, in bytes. Each row includes
all three proofs and game relay traffic. All use the same short mobile GETs
within each game. The original Latency profile uses a 512-byte allowance,
default record counts and 32 online response bytes. Compact profiles use
384 bytes for maimai and 512 for CHUNITHM with the 4/3 record counts.

| Game | Profile | Setup upload | Later upload | Total upload | Total download |
| --- | --- | ---: | ---: | ---: | ---: |
| maimai | Original | 73,849,782 | 1,227,586 | 75,077,368 | 12,789,062 |
| maimai | CompactV2 | 50,657,426 | 2,189,612 | 52,847,038 | 5,895,250 |
| maimai | CompactV3 | 46,247,688 | 1,946,803 | 48,194,491 | 5,414,550 |
| CHUNITHM | Original | 73,850,176 | 1,597,530 | 75,447,706 | 12,854,773 |
| CHUNITHM | CompactV2 | 54,624,890 | 2,559,774 | 57,184,664 | 6,050,457 |
| CHUNITHM | CompactV3 | 49,722,218 | 2,271,833 | 51,994,051 | 5,985,575 |

For each role, the serial bridge samples setup until the game connection
opens. A mux frame begun before the cutoff counts entirely toward setup.
All 18 stream reports ended on complete frames. The byte totals are measured.
The operation estimates below use the pinned circuits and stream sizes.

- Original key derivation uses sixteen 725,700-byte streams per proof, or
  34,833,600 bytes across three proofs. AES uses sixty 164,000-byte streams
  plus two 41,000-byte key schedules per proof, or 29,766,000 bytes overall.
  The remaining setup traffic includes GHASH, transfers and mux framing.
- V3 key derivation uses twelve 520,700-byte streams and four key pads of
  705,200, 709,300, 713,400 and 713,400 bytes per proof. Total 27,269,100 bytes.
  AES uses 30 or 38 short blocks of 143,500 bytes, seven 164,000-byte blocks,
  two 41,000-byte schedules and one 24,600-byte shared prefix per proof.
  This accounts for 16,678,800 bytes in maimai and 20,122,800 in CHUNITHM.
- Level 3 streaming Zstd reduced V3 proof traffic from 48,192,662 to
  47,623,723 bytes for maimai and 51,991,661 to 51,366,646 for CHUNITHM.
  This excludes the game relay and uses the offline round-trip check above.
  The browser ships no Zstd encoder.

### Combined native experiments

The following medians cover three trials with a single local TLS session and
three pipelined GETs. All 60 paired native proofs passed, including checks
for server identity, hidden ranges and blinded cookie commitments. Download
is shown separately because it can increase even as upload falls.

| Game | Request budget | V2 upload | V3 setup | V3 upload | V3 download | Ideal V3 upload at 50 kbps |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| maimai | 704 | 21,186,413 | 18,311,782 | 19,194,714 | 1,772,969 | 51.2 min |
| maimai | 624 exact | 20,015,341 | 17,263,910 | 18,146,838 | 1,765,451 | 48.4 min |
| CHUNITHM | 1,280 | 27,511,911 | 23,523,914 | 24,731,922 | 1,877,163 | 66.0 min |
| CHUNITHM | 1,185 exact | 26,340,321 | 22,476,700 | 23,686,804 | 2,348,077 | 63.2 min |

CHUNITHM keeps its synthetic friend list in all requests. These totals
exclude relay traffic. The exact cases have no request margin. All combined
cases still rely on known fixture boundaries, require game support for
pipelining and would need authenticated HTTP framing plus a different
admission and callback contract. They cannot be selected by the app.

A one-byte allowance with no game traffic produced median setup uploads of
12,739,284 bytes for V2 and 11,761,992 for V3. Even this V3 probe exceeds the
11,250,000 bytes available in a perfect 30-minute window at 50 kbps. Earlier
runs stopped at 3,750,000 queued bytes per proof under the snapshot's
600-second cap. Managed compute at `4cbee29` allows a proof to use the
remaining time on the ticket. The new tests below use this shared limit.

### Browser memory and startup

With Chromium limited to 5% of one CPU and unrestricted loopback, three
serial V3 proofs took 307.452 s for maimai and 311.649 s for CHUNITHM from
fixture issuance. The largest Wasm linear memory samples were 148,307,968
and 171,638,784 bytes. They exclude browser and OS memory. A quota on desktop
Linux approximates CPU scarcity. No physical phone was tested. The default
Android arm64 library was cross-compiled and its host binding tests passed.

Both builds reproduced twice. The default build rejected V3 and passed
both games' V2 browser proofs. Its cold-start test used the 5% browser
quota, 50 kbps and 800 ms delay per response. The first login relay opened
after 239.830 s with 1,318,506 bytes including injected failures. Reload
added 5,030 bytes and 18.449 s. The separate unthrottled manual retry passed.

| Wasm package | Parts | Brotli bytes | Gzip bytes | Largest compressed retry |
| --- | ---: | ---: | ---: | ---: |
| Default `207c44ea8cb404c5` | 12 | 1,267,645 | 1,450,659 | 128,252 |
| Experimental `d9665397c533f580` | 12 | 1,271,620 | 1,458,984 | 126,823 |

### Tighter request budgets and the cost of one setup

The `--v3 --tight` fixture reserves three outbound TLS records for Finished,
one GET and close_notify. Only the server Finished is processed online.
Application decryption remains deferred, with the full 65,536-byte receive
limit and all tag checks. Both peers independently check an allowance of
32 extra bytes rounded up to a 16-byte block. Extra record fragmentation
or different headers can exhaust the allowance. Finer buckets also reveal
more about request length during negotiation.

Each row is one local Chromium run with three independent proofs. The last
column is the time to send all upload bytes continuously at 50,000 bits/s.

| Game | User-Agent | Account / rating / play allowances | Setup up | Later up | Total up | Total down | Ideal upload |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| maimai | Mobile | 320 / 304 / 336 | 43,020,250 | 1,950,841 | 44,971,091 | 6,216,316 | 119.9 min |
| maimai | Omitted | 288 / 272 / 304 | 42,151,648 | 1,893,901 | 44,045,549 | 6,209,730 | 117.5 min |
| CHUNITHM | Mobile | 512 / 496 / 512 | 48,087,464 | 2,270,051 | 50,357,515 | 5,613,581 | 134.3 min |
| CHUNITHM | Omitted | 480 / 464 / 480 | 47,218,584 | 2,213,057 | 49,431,641 | 5,543,457 | 131.8 min |

Removing the optional 43-byte header on each request saves two AES blocks
per proof. The six fewer 143,500-byte streams explain 861,000 bytes of
savings. The remaining reduction comes from the other setup and later
traffic. Total estimated AES traffic without the header was 12,681,300 and
17,703,800 bytes. Key derivation still used an estimated 27,269,100 bytes
in each game. Streaming Zstd on the proof channel reduced 44,043,849 to
43,543,843 bytes and 49,429,380 to 48,854,797 bytes, respectively.
The synthetic server accepts the omitted header. Real game behavior is
unknown. The browser app and managed admission remain unchanged.

The `setup_only` control with one byte and 3/1 records sent a median of
11,589,430 bytes over three V3 runs. This exceeds 11,250,000 bytes before
any game exchange. The control measures this implementation only.

The native `compare_combined_tight` control completed 24 additional proofs
over three runs. Each pair compares identical requests with fresh commitments.
The tighter versions use 3/1 records. OriginTight adds the 32-byte margin
only once. OriginTightExact has no margin. These medians exclude the relay.
The constraints on HTTP framing, pipelining, admission and callbacks from the
combined experiment above still apply.

| Game | Allowance | Setup up | Total up | Total down | Ideal upload at 50 kbps |
| --- | ---: | ---: | ---: | ---: | ---: |
| maimai | 656 | 17,381,278 | 18,264,236 | 1,764,581 | 48.7 min |
| maimai | 624 exact | 17,091,698 | 17,974,556 | 1,762,559 | 47.9 min |
| CHUNITHM | 1,232 | 22,592,920 | 23,803,124 | 2,349,671 | 63.5 min |
| CHUNITHM | 1,185 exact | 22,303,480 | 23,513,612 | 2,347,369 | 62.7 min |

### The 30-minute ticket on a slow link

Run these commands while the experimental browser build is present, before
restoring the default package. The wrapper requires a Linux user systemd
session. Append `--chunithm` to each test command for the second game.
The two runs with `--serial` begin the timer before the first setup. The last
three complete setup on unrestricted loopback first and issue a new synthetic
session ID at the start of throttling.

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
  export CARGO_PROFILE_TEST_OPT_LEVEL=2 CARGO_PROFILE_TEST_DEBUG=0
  export CHROMIUM_PATH="$wrapper"
  # Confirm that the expected failure is the account setup byte limit.
  mkdir -p artifacts
  if node scripts/test-prepared-proof.mjs --v3 --tight --sizes --serial --slow > artifacts/ticket-limit.log; then
    echo 'Unexpectedly completed within the byte budget' >&2
    exit 1
  fi
  grep -F '"event":"budgetExceeded","reason":"ticketBytes","role":"account"' artifacts/ticket-limit.log
  # Fast link, with two real WebSocket disconnections per setup.
  node scripts/test-prepared-proof.mjs --v3 --tight --sizes --serial --disconnect
  # Prepared sessions, with pauses and optionally two disconnections per online proof.
  node scripts/test-prepared-proof.mjs --v3 --tight --sizes --slow
  node scripts/test-prepared-proof.mjs --v3 --tight --sizes --slow --disconnect
  node scripts/test-prepared-proof.mjs --v3 --tight --sizes --slow --disconnect --no-user-agent
)
```

At 50 kbps from the start, both games crossed the shared ticket's theoretical
byte budget during account setup. No role finished. The fixture stops when
the traffic queued by Chromium exceeds what could possibly fit, even if all
remaining processing were free. The managed service enforces a deadline.
It does not itself impose the fixture's byte cutoff. Forwarded bytes reached
the relay's TCP write call and may still have been buffered.

| Game | Elapsed until cutoff | Queued up | Forwarded up |
| --- | ---: | ---: | ---: |
| maimai | 1,333.348 s | 11,250,205 | 8,114,303 |
| CHUNITHM | 1,334.499 s | 11,250,235 | 8,118,391 |

The slow link shares 50 kbps per direction across proof and game sockets,
with 400 ms propagation each way and three transmission pauses totaling
30 seconds. It excludes IP, TCP and WebSocket headers, connection handshakes
for the outer transport, session issuance and the fixture's result checks
from bandwidth accounting. It includes the inner TLS traffic. Loopback
buffering differs from a real radio.

### Disconnect and recovery experiment

The fixture terminates the browser's proof WebSocket twice per role. It drops
one payload and later accepts another payload but drops its acknowledgement.
In the fast serial test those cuts cross 4 and 8 MB of setup. With
`--slow --disconnect`, cuts cross 128 and 256 KB of proof upload after preparation.
Each direction retains up to 64 KiB of unacknowledged payload. Peers exchange
byte offsets and resume on the same native TCP stream. A reconnect has 60 s
to synchronize. Tests cover offsets, duplicate delivery, byte accounting,
expiry, retry bounds and draining the final blocked write before close.

On fast loopback with the 5% CPU quota, the serial runs survived all six
setup disconnects per game. The columns count application bytes. Control
traffic includes framing on the original connection as well as reconnects.

| Game | Resent up | Control up | Total attempted up | Elapsed | Largest sampled Wasm memory |
| --- | ---: | ---: | ---: | ---: | ---: |
| maimai | 246,406 | 58,628 | 45,275,761 | 301.251 s | 144,703,488 B |
| CHUNITHM | 271,062 | 65,824 | 50,694,303 | 357.901 s | 176,816,128 B |

With advance preparation, all three proofs could finish within the simulated
ticket. The first upload column uses the fast link. The second and the elapsed
column cover only the throttled phase. Both upload columns include all measured
attempts, including offsets and retries where enabled. Memory is sampled Wasm
linear memory, excluding other browser and system allocations.

| Game | User-Agent | Online disconnects | Fast upload | Timed upload | Timed elapsed | Largest sample |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| maimai | Mobile | 0 | 43,020,696 | 1,953,363 | 950.251 s | 193,003,520 B |
| maimai | Mobile | 6 | 43,064,930 | 2,057,084 | 1,009.850 s | 193,069,056 B |
| maimai | Omitted | 6 | 42,195,284 | 1,999,690 | 995.748 s | 191,102,976 B |
| CHUNITHM | Mobile | 0 | 48,088,192 | 2,272,389 | 876.299 s | 233,504,768 B |
| CHUNITHM | Mobile | 6 | 48,137,446 | 2,378,152 | 919.436 s | 249,888,768 B |
| CHUNITHM | Omitted | 6 | 47,267,746 | 2,320,730 | 890.441 s | 227,344,384 B |

In the two runs without User-Agent, fast setup took 153.399 and 192.300 s.
The timed downloads were 3,051,757 and 2,159,876 bytes. Across both phases,
maimai uploaded 44,194,974 bytes including 87,189 resent. CHUNITHM uploaded
49,588,476 bytes including 87,147 resent. The `transport` event separates
`timedUpload` and `timedDownload` from totals for the whole run. The `passed`
event reports logical payload, excluding recovery control bytes and retries.

This local test requires three waiting, single-use peers. It omits managed
admission, idle enforcement, game sign-in, real ticket issuance and callback.
It keeps the tab, both processes and the game connection alive. The replacement
socket has no production authentication. No state persists across process loss.
A deployment would need a way to reserve and expire resources, authenticate a
reconnect and redeem prepared state exactly once against a fresh ticket. Setup
still has to cross the network. No full run starting on 2G met the target.
