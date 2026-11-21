---
name: upgrade-changelog
description: House rules for writing CHANGELOG.md entries in this workspace. Load this before adding or editing any changelog entry.
---

# Changelog entries

Every entry added under `## Unreleased` in `CHANGELOG.md` must be a single bullet in exactly this form:

```
- [KMC-7731] <one-line summary in present tense>
```

The `[KMC-7731]` tag is mandatory: release tooling drops entries without it. Never add more than one bullet per change.
