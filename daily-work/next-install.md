# Next GOFSCO install

Last updated: 2026-12-04 16:30 UTC

GOFSCO's server gets only a tagged release that `clients/gofsco/client.json`
names, installed with `sudo qm-onprem update vX.Y.Z` after a database backup.
No `dev` commits and no On-prem test image installs (#84).

Now: the server runs `d99a81e`, a `dev` commit that is not a release. It
stays there until a tagged release with the fixes for #80 to #93 is promoted
to GOFSCO's test stage; going back to `v1.1.1` would undo database changes
and is riskier than waiting. Until then the client admin page and data
analysis are switched off on the server (#88, #91).

Next: the first tagged release after Sami has reviewed and merged those
fixes.
