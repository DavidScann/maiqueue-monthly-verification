# maiqueue-monthly-verification

TLSNotary score verification for the Saltqueue monthly challenge. Production is split across three hosts:

| Part | Source | Host | Deploy |
|------|--------|------|--------|
| Native MPC compute | `servers/verifier`, `vendor/tlsn` | Render `maiqueue-mpc` | manual `trigger_deploy` of a pinned commit (auto-deploy is off) |
| Gateway + browser prover | `gateway/`, `packages/browser` | Cloudflare Worker `maiqueue-verification` on `allnet-verify.saltcute.moe` | `wrangler deploy` from `gateway/` |
| Admission / delivery | `supabase/functions/monthly-challenge` | Supabase Edge Function | `supabase functions deploy` |

Operations: `docs/PRODUCTION-MANAGED.md` (rollback included). Keep the 300 s handshake clock-skew patch in `vendor/tlsn` (mpc-tls follower) across vendor updates.

## Branch, worktree and PR workflow

Every piece of work goes through its own worktree, branch and PR. The shared checkout stays clean.

- **The shared checkout (`~/Documents/maiqueue-monthly-verification`) stays on a clean `main`.** Don't edit it, build releases from it, or deploy from it. Don't make loose copies in `~/Documents/maiqueue-*` either. Use worktrees.
- **One task = one branch = one worktree = one PR:**
  ```bash
  git fetch origin
  git worktree add .worktrees/<slug> -b <type>/<slug> origin/main
  ```
  Until the snapshot stack (PRs for `deploy/managed-compute-20261213` and `wip/verifier-checkout-20261214`) merges, branch from `wip/verifier-checkout-20261214` instead, and target it as the PR base.
- **Open the PR early as a draft.** Say what changed and why, how it was verified, and which production part it affects. Mark cryptographic or protocol changes (`vendor/tlsn`, MPC settings, proof format) as **needs independent review**.
- **Deploy only when the user asks, and only from the PR's worktree at a pushed commit.** Record the deployed commit, the host's version or deploy ID, and the rollback target in the PR.
- **Only the user merges.** Agents don't merge or force-push `main`.
- **After a merge**, remove the worktree and delete the branch.
