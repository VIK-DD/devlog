<div align="center">

# 📡 Devlog

### A self-hosted GitHub activity feed for Discord

Follow commits, builds and releases from your public and private repositories
in one Discord channel.

[Feed preview](#-feed-preview) ·
[Quick start](#-quick-start) ·
[GitHub events](#-github-events) ·
[Oracle VM deployment](#-oracle-vm-deployment)

[![CI](https://github.com/VIK-DD/devlog/actions/workflows/ci.yml/badge.svg)](https://github.com/VIK-DD/devlog/actions/workflows/ci.yml)
[![Node.js 22.13+](https://img.shields.io/badge/Node.js-22.13%2B-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![GitHub App](https://img.shields.io/badge/GitHub-App-181717?logo=github&logoColor=white)](https://docs.github.com/en/apps)
[![Discord embeds](https://img.shields.io/badge/Discord-Embeds-5865F2?logo=discord&logoColor=white)](https://discord.com/developers/docs/resources/message#embed-object)
[![SQLite persistence](https://img.shields.io/badge/SQLite-Persistence-003B57?logo=sqlite&logoColor=white)](https://sqlite.org/)

</div>

---

## ✨ What Devlog shows

- **🔔 Repository activity.** Events from the same repository that arrive within five minutes of the first event share a Discord card with **Commits**, **CI** and **Updates** sections.
- **🟣 Pushes and commits.** Each push shows the branch, commit count, a short preview and a link to the GitHub comparison.
- **🟢 Builds and deployments.** Workflow runs update their original card as they progress. The CI section shows linked jobs, and the card highlights failures, running workflows and successful builds.
- **🔒 Private repositories.** Install one GitHub App per account or organization. Choose **All repositories** to include private repositories and repositories created later.
- **🟢 Discord presence.** Devlog appears online with the activity **Watching GitHub commits**.

## 🎨 Feed preview

<table>
<tr>
<th align="left">🟣 Push</th>
<th align="left">🟢 Build</th>
</tr>
<tr>
<td valign="top">
<strong>Atlas</strong><br />
<strong>2 commits on main</strong><br />
• Validate settings on startup<br />
• Refresh the activity dashboard<br /><br />
<sub>by octocat · Today at 2:31 PM</sub>
</td>
<td valign="top">
<strong>Atlas</strong><br />
<strong>✅ Build and deploy</strong><br />
Finished successfully on <strong>main</strong> · Deploy UI<br /><br />
<sub>by octocat · Today at 2:33 PM</sub>
</td>
</tr>
</table>

Run `npm run preview` to generate example push, success and failure payloads with sample data.

## 🚀 Quick start

Requires **Node.js 22.13+**. The bot uses Node's built-in modules and SQLite.

```bash
git clone https://github.com/VIK-DD/devlog.git
cd devlog
cp .env.example .env
```

1. Create an application in the [Discord Developer Portal](https://discord.com/developers/applications) and install it on your server with the `bot` scope. Grant **View Channel**, **Send Messages** and **Embed Links** in your destination channel. Enable **Developer Mode** to copy the channel ID.
2. Create a [GitHub App](https://github.com/settings/apps/new). Enable its webhook and set the URL to `https://YOUR-HOST/webhooks/github`. Generate a secret with `openssl rand -hex 32`, configure the repository permissions below and subscribe to the events you want.
3. Generate a private key for the GitHub App. Set the following values in `.env`.

   | Variable | Purpose |
   | --- | --- |
   | `GITHUB_WEBHOOK_SECRET` | The secret shared with the GitHub App webhook |
   | `GITHUB_APP_ID` | The numeric GitHub App ID |
   | `GITHUB_APP_PRIVATE_KEY_FILE` | PEM file used to fetch commits omitted from large pushes |
   | `DISCORD_BOT_TOKEN` | The token from the Discord application's **Bot** page |
   | `DISCORD_CHANNEL_ID` | The destination channel ID |
   | `GITHUB_LOGIN` | Optional login filter. Leave blank for activity from all actors. |

4. Start the bot with `npm start`. Put an HTTPS reverse proxy or tunnel in front of the listener and allow request bodies up to 25 MiB. Check `GET /healthz`.
5. Install the GitHub App under **Install App → All repositories**, then push to a repository. GitHub's **Advanced → Recent deliveries** should show HTTP 202 for the push.

By default, the service listens on `127.0.0.1:3000` and stores its queue at
`data/devlog.sqlite`. Set `HOST=0.0.0.0` when your container platform routes
traffic to the process. Use one instance and a persistent volume for SQLite.

## 🔔 GitHub events

| Repository permission · read-only | Events |
| --- | --- |
| Contents | Push, Release, Create, Delete, Workflow dispatch, Commit comment |
| Actions | Workflow job, Workflow run |
| Pull requests | Pull request, Pull request review, Review comment, Review thread |
| Issues | Issues |
| Issues or Pull requests | Issue comment |
| Deployments | Deployment, Deployment status |
| Discussions | Discussion, Discussion comment |
| Metadata | Repository, Fork, Star, Watch |
| Checks | Check run, Check suite |
| Commit statuses | Status |

Enable **Workflow run** for the overall result and **Workflow job** for job status
inside the same card. A rerun updates that card with the new attempt. Manual
workflow triggers, GitHub Actions checks and check-suite requests are omitted from the feed.
**Create** and **Delete** may also surface through **Push** when
the same branch or tag changes. Other subscribed repository events appear under
**Updates** with their event names and GitHub links. [GitHub webhook event reference](https://docs.github.com/en/webhooks/webhook-events-and-payloads)

## ☁️ Oracle VM deployment

| Component | Location |
| --- | --- |
| Bot | `Devlog` in PM2 on `127.0.0.1:8310` |
| HTTPS webhook | `https://devlog.novaguard.fun/webhooks/github` |
| Production configuration | `/etc/devlog` |
| Persistent queue | `/var/lib/devlog-pm2/devlog.sqlite` |
| Active release | `/opt/devlog/current` |

The VM checks `VIK-DD/devlog` on `main` about once a minute. A new commit is
fetched with a read-only deploy key, syntax-checked, then activated by restarting
the Devlog process in PM2. If the new process fails its health check, the updater restores the
previous release. It tries again when `main` advances to a different commit.

```bash
pm2 status
pm2 logs Devlog --lines 30 --nostream
systemctl status devlog-auto-update.timer
journalctl -u devlog-auto-update.service -n 30 --no-pager
sudo systemctl start devlog-auto-update.service
```

The updater deploys `src/` and `package.json`. The VM runs the app as the
unprivileged `devlog-runtime` user. The PM2 declaration, systemd timer and
privileged scripts are managed on the VM by the administrator. Their source
is in [`deploy/`](deploy/), alongside the credential setup helper.

## 🛡️ Delivery and privacy

- Restrict the Discord channel to members who may see private repository names and commit subjects.
- Devlog validates GitHub signatures and queues accepted deliveries in SQLite before acknowledging them. It retries Discord failures and preserves repository cards across restarts.
- The feed starts after installation. GitHub can omit oversized events, and some large pushes include only part of the commit list. Devlog tries to retrieve the remainder and labels partial lists when it cannot. [GitHub push payload limits](https://docs.github.com/en/webhooks/webhook-events-and-payloads#push)
- For webhooks GitHub sent while the endpoint was unavailable, use **Redeliver** in **Recent deliveries**. [GitHub webhook redelivery](https://docs.github.com/en/webhooks/testing-and-troubleshooting-webhooks/redelivering-webhooks)

---

<p align="center">
  <a href="LICENSE">MIT</a> © 2026 VIK-DD
</p>

<p align="center">
  <strong>Calm, capable and yours</strong> · Made in Moldova 🇲🇩
</p>
