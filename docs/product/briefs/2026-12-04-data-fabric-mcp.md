# Data Fabric as a company data source (MCP)

Last updated: 2026-12-04 09:30 UTC
Owner: EWP
Status: draft (fact-finding; nothing approved)

## The problem or request

GOFSCO's data platform team runs a Data Fabric: a catalogue of the company's
data sets. They are finding out whether the agent could read from it, so
staff can ask questions of company data in plain words. They are thinking of
a read-only MCP server with catalogue tools per data set.

This brief records what the agent already supports and what is still open.
Nothing has been approved by GOFSCO or by the owner.

## Who asked, and who it helps

- Raised by GOFSCO's data platform team (fact-finding).
- Would help company staff who need answers from company data.
- Would help the data team: access stays under their own rules.

## Proposed answer

Use the agent's existing company MCP data sources. No new feature is needed
for a first connection.

| Question | What the agent does today |
|---|---|
| How is it added? | A company admin adds the MCP server's https address in the admin console (up to 20 sources a company) |
| Who sees what (RBAC)? | Set the source to "each person signs in". Each person connects with their own account through OAuth, so the Data Fabric applies its own rules per person. The other mode, "shared", uses one admin sign-in for everyone and would not keep per-person rules |
| Read only? | Tools the server marks as read-only are on by default. The admin can turn tools on or off |
| Internal address | The server only reaches internal hosts listed in its allowed-hosts setting (`QM_PRIVATE_HOSTS`). The Data Fabric host must be added there |
| Internal certificate | If the Data Fabric uses the company's internal certificate authority, the server must be set to trust it |
| How the agent uses it | The MCP server's own tools, for example a catalogue search, are offered to the model as function tools. The model picks the data set and asks |
| Where the data goes | Results are added to the chat like any other text. They go to the company's AI provider (Claude at GOFSCO today), the same as all chat text |
| Later | Data analysis part 2 can run calculations and charts on MCP data in the sandbox |

Limits to know:

- Every member of the company sees the same list of tools. Per-person or
  per-role tool visibility is not supported. The per-person sign-in still
  limits what data comes back.
- Data from the Data Fabric is treated as untrusted text, like web pages.

## What it would take (rough size, who)

| Step | Who | Size |
|---|---|---|
| Data team: an MCP server over https, read-only tools, OAuth sign-in per person | GOFSCO data team | Theirs |
| Add the host to the allowed-hosts setting; trust the internal certificate if needed | EWP | Small |
| Admin adds the source with "each person signs in" | GOFSCO admin | Small |
| Test with two people with different access | EWP and GOFSCO | Small |
| Review what data may go to the AI provider | GOFSCO | Their decision |

## Decision needed

- GOFSCO: whether to go ahead at all, and which data sets.
- GOFSCO: agree that data the agent reads is sent to the company's AI
  provider with the question, like all chat text.
- Owner: whether per-role tool visibility is needed before go-live.
