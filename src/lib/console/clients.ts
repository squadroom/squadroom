// The native clients' pinned versions and where the Console installs them:
// one source for the Console's agent registry (src/lib/console/agents.ts)
// and the Console's setup script, which reads the versions from this file.
// Browser-safe.
//
// Each npm client's version lives in one place: the package.json the setup
// script installs it from (scripts/console/clients/<name>), which Dependabot
// raises. This file reads it from there, so the two can't drift.
import claude from "../../../scripts/console/clients/claude/package.json" with { type: "json" };
import codex from "../../../scripts/console/clients/codex/package.json" with { type: "json" };
import gemini from "../../../scripts/console/clients/gemini/package.json" with { type: "json" };
import grok from "../../../scripts/console/clients/grok/package.json" with { type: "json" };
import kimi from "../../../scripts/console/clients/kimi/package.json" with { type: "json" };
import opencode from "../../../scripts/console/clients/opencode/package.json" with { type: "json" };

/** The exact version a client folder's package.json pins for `pkg`. */
function pinned(manifest: { dependencies: Record<string, string> }, pkg: string): string {
  const version = manifest.dependencies[pkg];
  if (!/^\d+\.\d+\.\d+$/.test(version ?? "")) throw new Error(`no exact version of ${pkg} in its client package.json`);
  return version;
}

// Exact client versions are verified by offline protocol tests and local
// probes. Opus 5.5 requires Claude Code 2.1.280 or newer: 2.1.282's bundled
// model table lists Fable 5.1 (claude-fable-5-1) with a 2.1.251 minimum; the
// same table's 2.1.280 for Opus 5.5 is the floor the API enforced.
export const CLIENT_VERSIONS = {
  codex: pinned(codex, "@openai/codex"),
  claude: pinned(claude, "@anthropic-ai/claude-code"),
} as const;
/** The Console's ACP clients: npm package and pinned version, installed
 * for the `agent` user by setup-agent-user.sh into the clients folder; the
 * key is the executable's name. Each is verified offline through the ACP
 * conformance matrix and runs at Code edit or Code analysis. */
export const ACP_CLIENTS = {
  opencode: { package: "opencode-ai", version: pinned(opencode, "opencode-ai") },
  gemini: { package: "@google/gemini-cli", version: pinned(gemini, "@google/gemini-cli") },
  grok: { package: "@xai-official/grok", version: pinned(grok, "@xai-official/grok") },
  kimi: { package: "@moonshot-ai/kimi-code", version: pinned(kimi, "@moonshot-ai/kimi-code") },
} as const;
/** Antigravity CLI: Google ships it as one binary in a tarball, not on npm.
 * setup-agent-user.sh downloads the exact build for the Mac's architecture,
 * checks its SHA-512 and installs it root-owned and read-only (it would
 * otherwise update itself in the background) into
 * `<clients>/antigravity-<version>/antigravity`, linked as
 * `<clients>/bin/antigravity`. Builds and hashes from Google's update
 * manifests, 2026-11-22. */
export const ANTIGRAVITY_CLIENT = {
  version: "1.5.14",
  builds: {
    arm64: {
      url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.14-5302690847260672/darwin-arm/cli_mac_arm64.tar.gz",
      sha512: "26830fd46bfb9200d073cf3e71bf94b707552557b4380ec01afd6e99f3a2b030e65422dab1867f77318078692defc859a7547d17ec4b0b1e9369f13c9c3caea6",
    },
    x64: {
      url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.14-5302690847260672/darwin-x64/cli_mac_x64.tar.gz",
      sha512: "1b6a1fc6dbe46ba6d9d0405d1b6095189f35ebfc4c3c33ceb1fd1b6d0c9fd702b52ac10b64b8b52aed0d8d71ae02c5df3cffd5e3e3d37549c2daffcce2a853c7",
    },
  },
} as const;
/** Where scripts/console/setup-agent-user.sh installs the Console's clients
 * by default (`CONSOLE_CLIENTS_DIR` moves it; src/lib/console/config.ts). */
const DEFAULT_CONSOLE_CLIENTS_DIR = "/opt/console-clients";
/** A client's executable under the clients folder. */
export function consoleClientPath(name: string, dir: string = DEFAULT_CONSOLE_CLIENTS_DIR): string {
  return `${dir}/bin/${name}`;
}
