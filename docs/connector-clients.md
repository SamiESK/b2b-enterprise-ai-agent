# Connecting a hosted MCP client with an HTTPS callback

QuickMind's MCP endpoint is `https://api.tryquickmind.com/mcp`. Its public OAuth
clients use dynamic registration and mandatory PKCE S256. A hosted client such as
Executor can use HTTPS; it does not need to run on localhost.

## Why local OpenCode can connect while hosted Executor cannot

Local clients can return to an allowed loopback callback. Hosted clients return
to their own HTTPS origin. QuickMind admits its built-in AI-app callbacks and
loopback URLs, plus **exact additional HTTPS URLs** selected by its operator using
`CONNECTOR_EXTRA_REDIRECTS` (`server/connectorOAuth.js`).

Executor's registration failure can describe this as a loopback-only restriction.
That wording is not the complete QuickMind policy: an otherwise valid hosted
callback still needs operator approval. Entering a client ID manually does not
grant a callback permission that the server has not approved.

## Approve the actual callback

Use the complete URL shown by the specific Executor instance. For example, a
hosted instance might use the following URL (replace the example with its real value):

```text
https://executor.example:4788/api/oauth/callback
```

The scheme, hostname, port, path and query must match exactly. A default callback
on `executor.sh`, a different port, or a trailing slash is a different destination.
Do not replace the list with a hostname wildcard or admit every HTTPS destination.

The API process must receive this entry in its comma-separated setting:

```text
CONNECTOR_EXTRA_REDIRECTS=https://executor.example:4788/api/oauth/callback
```

If other approved entries already exist, preserve them and append the new exact
URL once. This is authorization policy, even though the URL itself is not a secret.
Keep instance-specific choices in deployment configuration rather than hardcoding
one developer's tailnet into the product defaults.

## Deployment configuration

An authorized QuickMind operator applies the change; this document does not
authorize a production update or restart.

| Deployment | Configuration source |
| --- | --- |
| Single-host production stack | SSM parameter `/quickmind/production/api/CONNECTOR_EXTRA_REDIRECTS` |
| Other single-host environment | `/quickmind/<environment>/api/CONNECTOR_EXTRA_REDIRECTS` |
| Legacy ECS stack | `plain_env.CONNECTOR_EXTRA_REDIRECTS` in that environment's Terraform configuration |
| Local development | `CONNECTOR_EXTRA_REDIRECTS` in the API process environment |

For the host stack, `infra/host/stack/bin/render-env.sh` loads every parameter in
the API group into `api.env`, and the API service in `compose.yaml` consumes it.
Updating SSM alone does not update an already running container. The authorized
configuration change must render the environment and **recreate the API container**
with the current image. A plain container restart keeps its old environment. Use
the existing approved procedure; do not hand-edit generated env files or dump the
full secret-bearing environment for inspection.

Before applying, record the previous value or absence of **this parameter only**
for rollback and verify the intended AWS account/environment. Preserve the existing
parameter type and unrelated values. For ECS, review the task-definition change
and rollout through its normal infrastructure process.

### Preview and apply the host-stack setting

The operator helper works for any hosted client, not only Executor. Run it from
the checkout on a POSIX workstation with Node 22+ and an authenticated AWS CLI.
Select the intended AWS profile normally and replace the example account ID:

```bash
node server/scripts/configure-connector-callback.js \
  --environment production --account-id 123456789012
```

Enter the real callback at the prompt. It stays out of command-line history and
is not printed in the resulting plan. For non-interactive use, supply a private
single-URL file with `--callback-file /absolute/path/to/callback.txt`.

The default is read-only: the helper verifies the account and reads only the
named setting. If the exact callback is already present, it does nothing. It
does not register an OAuth client or contact the callback host.
Applying requires `ssm:GetParameter`, `ssm:DescribeParameters`, `ssm:PutParameter`
and the applicable KMS permissions for an existing encrypted parameter.

After approving the preview, create a private backup directory **outside the
checkout** and explicitly apply. Use a new backup filename for each update:

```bash
mkdir -p "$HOME/.local/state/quickmind"
chmod 700 "$HOME/.local/state/quickmind"
node server/scripts/configure-connector-callback.js \
  --environment production --account-id 123456789012 \
  --apply --backup-file "$HOME/.local/state/quickmind/callback-before.json"
```

The helper writes a mode-0600 rollback record before mutation, preserves existing
entries and the existing parameter type/tier/KMS key, and verifies the resulting
parameter version/value. A new parameter uses `String`. The URL is passed to AWS
through stdin rather than command-line arguments. Permission/network errors fail
closed rather than being mistaken for a missing setting.

Serialize operator updates to this parameter: SSM does not provide an atomic
compare-and-swap operation. The helper checks for changes immediately before the
write, but cannot eliminate the final concurrent-write window. If it reports an
uncertain write, inspect that one parameter and the saved record before retrying.
Keep the backup private until the change is accepted and the rollback window ends.

### Activate the setting

`--apply` updates SSM only; it deliberately does not restart production. After
this PR's stack update is deployed, an authorized operator in a privileged Bash
shell on the QuickMind host can use the stack functions below. Review any other
pending API SSM changes first: activation reloads the complete API environment.

```bash
cd /opt/quickmind/stack
. bin/common.sh
take_lock
api_id="$(dc ps -q api)"
test -n "$api_id"
running_image="$(docker inspect --format '{{.Image}}' "$api_id")"
configured_image="$(dc config --images api)"
local_image="$(docker image inspect --format '{{.Id}}' "$configured_image")"
test "$running_image" = "$local_image"
bin/render-env.sh api
dc up -d --no-deps --force-recreate --pull never api
```

The image-ID check stops rather than switching to a different cached image behind
the same tag. The renderer's `api` mode leaves GoTrue/database env files alone,
including generated Apple settings. The Compose command recreates **only the API
service**, without pulling an image or restarting dependencies. A brief API
interruption is possible; normal API startup/migration checks still run. Check API
health through the existing operator procedure and close this shell to release the
deployment lock, then perform the client verification below.

For rollback, use the private record to restore the previous value with its
original type/key (or delete this parameter if the record says it was absent),
then repeat the authorized activation. Coordinate with other operators first;
do not overwrite a subsequent legitimate change with an old backup.

This setting is separate from GoTrue's `GOTRUE_URI_ALLOW_LIST` and API/browser CORS.
Those do not approve MCP dynamic-registration callbacks. No changes to their
allowlists, token scope, consent, MFA, plan gates or PKCE are needed for this fix.

## Verify from the affected client

After the authorized API reload:

1. Retry Executor's automatic OAuth setup with the same QuickMind MCP URL.
2. Complete QuickMind sign-in/MFA and approve the intended read categories.
3. Confirm the browser returns to the exact Executor callback and the connection
   completes. The browser must be able to reach the tailnet HTTPS URL, including
   its port and valid TLS certificate; QuickMind redirects the browser rather than
   connecting to that callback itself.
4. Confirm an intended MCP read succeeds. Do not infer this from registration
   alone. If a later error concerns `Origin`, token exchange or network access,
   capture that distinct sanitized error rather than broadening this redirect rule.

Rollback restores the previous parameter value/absence and reloads the API through
the authorized procedure. Removing callback admission is not revocation of existing
grants; use the connection-management flow for any separately authorized revocation.
