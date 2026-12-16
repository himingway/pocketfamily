import crypto from "node:crypto";
import * as webpush from "web-push";

function printUsage(): void {
  console.log(`PocketFamily Admin CLI
Usage:
  node dist/cli.js gen-secrets                       Generate random JWT_SECRET and ADMIN_SECRET
  node dist/cli.js gen-vapid                         Generate VAPID public/private keys for Web Push
  node dist/cli.js invite --role <dad|home> [--hours 24] [--url http://127.0.0.1:3000]
                                                     Create a one-time device pairing invite code
`);
}

function getArg(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0];

  if (!cmd || cmd === "--help" || cmd === "-h") {
    printUsage();
    return;
  }

  if (cmd === "gen-secrets") {
    console.log(`JWT_SECRET=${crypto.randomBytes(32).toString("base64url")}`);
    console.log(`ADMIN_SECRET=${crypto.randomBytes(24).toString("base64url")}`);
    return;
  }

  if (cmd === "gen-vapid") {
    const keys = webpush.generateVAPIDKeys();
    console.log(`VAPID_PUBLIC_KEY=${keys.publicKey}`);
    console.log(`VAPID_PRIVATE_KEY=${keys.privateKey}`);
    return;
  }

  if (cmd === "invite") {
    const role = getArg(args, "--role");
    if (role !== "dad" && role !== "home") {
      console.error("Error: --role must be 'dad' or 'home'");
      process.exit(1);
    }
    const hoursRaw = getArg(args, "--hours");
    const expiresInHours = hoursRaw ? Number(hoursRaw) : 24;
    const baseUrl = (getArg(args, "--url") ?? `http://127.0.0.1:${process.env.PORT ?? "3000"}`).replace(
      /\/+$/,
      "",
    );
    const adminSecret = process.env.ADMIN_SECRET?.trim();
    if (!adminSecret) {
      console.error("Error: ADMIN_SECRET environment variable is required");
      process.exit(1);
    }

    const res = await fetch(`${baseUrl}/api/admin/invites`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Admin-Secret": adminSecret,
      },
      body: JSON.stringify({
        role,
        ttlSec: Math.max(60, Math.round(expiresInHours * 3600)),
        expiresInHours,
      }),
    });
    const body = (await res.json().catch(() => ({}))) as {
      code?: string;
      role?: string;
      expiresAt?: number;
      error?: string;
    };
    if (!res.ok || !body.code) {
      console.error(`Failed (${res.status}): ${body.error ?? "unknown error"}`);
      process.exit(1);
    }

    console.log(`Role:       ${body.role}`);
    console.log(`InviteCode: ${body.code}`);
    console.log(`ExpiresAt:  ${body.expiresAt ? new Date(body.expiresAt).toISOString() : "N/A"}`);
    return;
  }

  console.error(`Unknown command: ${cmd}`);
  printUsage();
  process.exit(1);
}

main().catch((err) => {
  console.error("CLI error:", err);
  process.exit(1);
});
