import "dotenv/config";

import { createRequire } from "node:module";
import {
  Client,
  Events,
  GatewayIntentBits,
  Partials
} from "discord.js";

import { VrStatus } from "discord-vr-status";
import {
  mkdir,
  readdir,
  chmod,
  access
} from "node:fs/promises";
import { resolve, join } from "node:path";

// ---------------------------------------------------------------
// Gateway identify properties (must run BEFORE client.login)
// In ESM there is no `require`, so we create one.
// ---------------------------------------------------------------
const require = createRequire(import.meta.url);

const wsPath = require.resolve("@discordjs/ws", {
  paths: [require.resolve("discord.js")]
});

const { DefaultWebSocketManagerOptions } = require(wsPath);

Object.assign(DefaultWebSocketManagerOptions.identifyProperties, {
  os: "android",
  browser: "Discord VR",
  device: "Discord VR"
});

console.log(
  "VR Identify:",
  DefaultWebSocketManagerOptions.identifyProperties
);

// ---------------------------------------------------------------
// Bot setup
// ---------------------------------------------------------------
const BOT_TOKEN = process.env.DISCORD_BOT_TOKEN?.trim();

if (!BOT_TOKEN) {
  console.error("Missing DISCORD_BOT_TOKEN in .env");
  process.exit(1);
}

const DATA_DIR = resolve("./data/users");

await mkdir(DATA_DIR, { recursive: true, mode: 0o700 });
await chmod(DATA_DIR, 0o700);

const pendingLogins = new Map();
const sessions = new Map();
const cooldowns = new Map();

function getAuthFile(userId) {
  return join(DATA_DIR, `${userId}.json`);
}

function getSession(userId) {
  if (!sessions.has(userId)) {
    sessions.set(
      userId,
      new VrStatus({
        authFile: getAuthFile(userId)
      })
    );
  }

  return sessions.get(userId);
}

const client = new Client({
  intents: [
    GatewayIntentBits.DirectMessages,
    GatewayIntentBits.MessageContent
  ],
  partials: [Partials.Channel]
});

client.once(Events.ClientReady, async () => {
  console.log(`Logged in as ${client.user.tag}`);

  // Restore previously authenticated users
  const files = await readdir(DATA_DIR);

  for (const file of files) {
    if (!/^\d+\.json$/.test(file)) continue;

    const userId = file.replace(".json", "");

    try {
      const vr = getSession(userId);
      await vr.start({ login: false });
      console.log(`Restored VR session: ${userId}`);
    } catch (error) {
      console.error(`Session restore failed for ${userId}:`, error.message);
    }
  }
});

client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot || message.guild) return;

  const userId = message.author.id;
  const command = message.content.trim();

  // Per-user cooldown
  const now = Date.now();
  const last = cooldowns.get(userId) || 0;

  if (now - last < 2000) return;
  cooldowns.set(userId, now);

  try {
    if (command === "!help") {
      return message.reply(
        "**Discord VR Status**\n\n" +
        "`!login` - Connect your own account\n" +
        "`!status` - Check your VR status\n" +
        "`!help` - Show commands"
      );
    }

    if (command === "!login") {
      const authFile = getAuthFile(userId);

      // Prevent replacing an existing account session accidentally
      try {
        await access(authFile);
        return message.reply(
          "You already have a saved login. Use `!status` to check it."
        );
      } catch {}

      const vr = getSession(userId);
      const login = await vr.createLoginUrl();

      pendingLogins.set(userId, {
        verifier: login.verifier,
        state: login.state,
        createdAt: Date.now()
      });

      return message.reply(
        "**Your personal login URL:**\n" +
        `${login.url}\n\n` +
        "Open the link, authorize, then send the complete Oculus redirect URL here.\n" +
        "This login link expires in 10 minutes."
      );
    }

    if (command === "!status") {
      const authFile = getAuthFile(userId);

      try {
        await access(authFile);
      } catch {
        return message.reply("You are not logged in. Send `!login` first.");
      }

      const vr = getSession(userId);
      const status = await vr.status();

      return message.reply(
        "```json\n" +
        JSON.stringify(status, null, 2).slice(0, 1700) +
        "\n```"
      );
    }

    // Accept the OAuth redirect URL only in the same user's DM
    if (
      command.startsWith("https://oculus.com/") ||
      command.startsWith("https://www.oculus.com/")
    ) {
      const pending = pendingLogins.get(userId);

      if (!pending) {
        return message.reply("Send `!login` first.");
      }

      if (Date.now() - pending.createdAt > 10 * 60 * 1000) {
        pendingLogins.delete(userId);
        return message.reply("Login expired. Send `!login` again.");
      }

      const redirect = new URL(command);

      if (!redirect.searchParams.has("code") ||
          !redirect.searchParams.has("state")) {
        return message.reply("Invalid redirect URL. Send the complete URL.");
      }

      if (redirect.searchParams.get("state") !== pending.state) {
        pendingLogins.delete(userId);
        return message.reply("Invalid login state. Start again with `!login`.");
      }

      const vr = getSession(userId);

      await vr.completeLogin({
        redirectUrl: command,
        verifier: pending.verifier,
        state: pending.state
      });

      await chmod(getAuthFile(userId), 0o600);
      pendingLogins.delete(userId);

      await vr.start({ login: false });

      return message.reply("Your VR login is complete! Use `!status`.");
    }

  } catch (error) {
    console.error(`Error for ${userId}:`, error);

    return message.reply(
      `Something went wrong: ${String(error.message).slice(0, 300)}`
    );
  }
});

client.login(BOT_TOKEN);
