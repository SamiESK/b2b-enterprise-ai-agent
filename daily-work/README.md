# Daily work

Last updated: 2026-12-04 14:45 UTC

How the two teams (Sami's team and EWP) work on this product together, and
the record of what has been installed where. Kept in the repository so both
teams read the same thing.

| File | What it is |
|---|---|
| [change-workflow.md](change-workflow.md) | The steps from a reported problem to production, and the GitHub tool used at each step |
| [actions-log.md](actions-log.md) | Every feature and fix installed on a server or released as an app, by date and time |
| [next-install.md](next-install.md) | What EWP plans to install on a client's server next, and its state |

## Rules for this folder

- Every README in the repository that a pull request changes gets its
  **Last updated** line set to the date and time (UTC) of that change.
- Nothing here contains server addresses, company ids, user text, keys or
  passwords. This is in addition to rule 3 in CLAUDE.md.
- `CHANGELOG.md` says what changed in the code. `actions-log.md` says what
  was installed, where and when. An entry in one links to the other through
  the issue number.
