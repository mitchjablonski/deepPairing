# Share a read-only review

Use this when someone needs to read a standalone review away from your
machine. The reader sees up to 24 recent artifact titles, types, statuses
and short text excerpts. A page contributes its summary. The interactive
HTML, source diff and local Companion controls stay on your machine.
Readers cannot comment, decide or approve from this view.

**Check the text before sharing.** Titles, summaries and plan steps can
contain sensitive details. The view refreshes while open, so later changes
to this session may also appear. To share a fixed revision, use an
[export](../README.md#what-you-get) instead.

## Set up the host once

Remote review is off by default. Issuing links requires a Linux host where
the daemon can verify private per-user storage. Your home directory and
its parents must be owned by you or root and must not allow group or other users to write. A home directory
under a shared writable parent such as `/tmp` disables issuance. Use a
dedicated HTTPS hostname for this project's reader and supply the TLS
reverse proxy.

1. Set these variables only for this project's daemon. Use a dedicated
   shell for the example below. Avoid shell profiles and shared agent
   settings. If two projects try to bind the same remote port, the second
   daemon fails to start. Choose a different port and hostname per project.
   Use your DNS name without a path, trailing slash, query or fragment.
   The port must be between 1024 and 65535 and outside the daemon discovery
   range (3847–3974 by default).

   ```sh
   export DEEPPAIRING_PUBLIC_URL=https://review.example.org
   export DEEPPAIRING_REMOTE_PORT=8443
   ```

2. Point that hostname only at the remote HTTP listener, here
   `127.0.0.1:8443`. Never forward the local Companion port. Preserve the
   public Host (including any non-default public port) and the browser's
   Origin. Keep caching off, limit request volume, and exclude request bodies
   and cookies from logs. The proxy handles sensitive data during redemption.
3. Start the daemon with those settings. An already running daemon needs
   a restart, which affects other sessions in this project. Coordinate
   before restarting it. Keep the daemon running while the reader uses it.
   A live invitation or browser grant can keep an otherwise idle daemon
   running for up to two hours and ten minutes from issuance.

## Invite and revoke

In your own interactive terminal at the project root, use the standalone
session ID returned by `deeppairing open`. The ordinary Companion link is
still local. Run this outside Claude Code and CI.

```sh
deeppairing remote invite <standalone-session-id>
```

Check the project, session ID and public origin. Type `invite` to confirm.
Send the entire printed link privately to one reader. Anyone with the link
can use it first. It works once within **10 minutes** and grants up to
**two hours** of read-only access. Each browser profile shares one access
cookie per origin. Use separate profiles to read different invitations on
the same origin at the same time.

To cancel all outstanding links and browser access for this session, run

```sh
deeppairing remote revoke <standalone-session-id>
```

If invitation creation was uncertain, revoke before retrying. Ending the
review or restarting the daemon also cancels access. An open page clears
on its next access check. Revocation cannot recall text a reader already
saw or saved. To disable the listener, remove the settings and restart.

The Bash hook asks about recognized invite commands in supported permission
modes. `bypassPermissions` removes that prompt. An agent running commands
as your OS user can access the same authority, even if the hook does not
recognize the command. Use a separate account or sandbox for isolation.
See the [trust boundary](../SECURITY.md#optional-read-only-remote-review).
