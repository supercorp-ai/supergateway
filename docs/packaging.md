# Packaging: winget, Scoop and homebrew-core

This is the maintainer's checklist for putting Supergateway into three package managers that take stable releases only:

| Package manager | Where it goes                                                       | Installs                                                 | Package name               |
| --------------- | ------------------------------------------------------------------- | -------------------------------------------------------- | -------------------------- |
| winget          | [microsoft/winget-pkgs](https://github.com/microsoft/winget-pkgs)   | the `supergateway-win-x64.zip` executable, as a portable | `SupercorpAI.Supergateway` |
| Scoop           | [ScoopInstaller/Main](https://github.com/ScoopInstaller/Main)       | the same zip                                             | `supergateway`             |
| homebrew-core   | [Homebrew/homebrew-core](https://github.com/Homebrew/homebrew-core) | the npm package, on Homebrew's Node                      | `supergateway`             |

Nothing here is submitted automatically the first time. Do it by hand after the next **stable** release (not a release candidate), once that release has its assets and is on npm.

## The Homebrew tap stays

`brew install supercorp-ai/tap/supergateway` keeps working exactly as before. The release workflow (`.github/workflows/binaries.yaml`) keeps pointing the tap at each release, and the tap keeps installing the standalone executable on Apple Silicon and Linux. Nothing in this page changes it.

Once homebrew-core has `supergateway`, a plain `brew install supergateway` installs homebrew-core's formula, which installs the npm package on Homebrew's Node. Anyone who installed from the tap keeps getting the tap's updates: Homebrew remembers which tap an installed formula came from. Use the full name, `supercorp-ai/tap/supergateway` or `homebrew/core/supergateway`, wherever both could be meant.

## 1. Generate the files

From a checkout of the release's tag, after the release has its assets and npm has the version:

```bash
node scripts/package-manifests.mjs 4.5.0
```

The script reads the release's `SHA256SUMS` and publication date, and hashes the npm tarball. It writes everything under `.package-manifests/` (pass a second argument for another directory), and refuses a prerelease version:

```
.package-manifests/
  winget/manifests/s/SupercorpAI/Supergateway/4.5.0/
    SupercorpAI.Supergateway.yaml
    SupercorpAI.Supergateway.installer.yaml
    SupercorpAI.Supergateway.locale.en-US.yaml
  scoop/supergateway.json
  homebrew-core/supergateway.rb
```

The winget manifests use schema 1.28.0, which is what new winget-pkgs manifests are written in.

## 2. winget

The first version of a new package is submitted by hand, so a person answers the winget-pkgs moderators' review.

On Windows, with winget:

```powershell
$manifests = ".package-manifests\winget\manifests\s\SupercorpAI\Supergateway\4.5.0"
winget validate --manifest $manifests

# Installing from a local manifest has to be enabled once, as administrator.
winget settings --enable LocalManifestFiles
winget install --manifest $manifests
supergateway --version          # in a new terminal: winget adds the command to PATH
winget uninstall --id SupercorpAI.Supergateway
```

winget-pkgs also has `Tools\SandboxTest.ps1`, which installs a manifest in Windows Sandbox: `.\Tools\SandboxTest.ps1 $manifests`.

Submit:

1. Fork [microsoft/winget-pkgs](https://github.com/microsoft/winget-pkgs) and copy the version folder to `manifests/s/SupercorpAI/Supergateway/4.5.0/` in it.
2. Commit, and open a pull request to `microsoft/winget-pkgs` titled `New package: SupercorpAI.Supergateway version 4.5.0`, filling in its template.

   Komac or wingetcreate can submit the same folder instead: `komac submit $manifests` or `wingetcreate submit --token <token> $manifests`.

3. Answer the bots and moderators until it is merged. The executable is not code-signed, so the validation pipeline may take longer over it.

**After it is merged, every later stable release is automatic.** The `winget` job in `.github/workflows/binaries.yaml` runs after each release's assets are uploaded. For a stable release, once `SupercorpAI.Supergateway` is in winget-pkgs, it runs [Komac](https://github.com/russellbanks/Komac) to open the pull request for the new version. It needs a repository secret:

- `WINGET_TOKEN`: a **classic** GitHub token with the `public_repo` scope (Komac cannot open the pull request with a fine-grained token), of the account whose fork of winget-pkgs the pull requests come from.

Without the secret, the job says so and succeeds, and nothing is opened. Before the package exists in winget-pkgs, the job says that and does nothing either.

## 3. Scoop

Scoop's Main bucket asks for an issue before a pull request: open a [package request](https://github.com/ScoopInstaller/Main/issues/new?template=package-request.yml) and wait for a maintainer to accept it. Supergateway meets the Main bucket's criteria: a command-line tool, over 500 stars, an English interface, a version-specific download URL and no install scripts.

On Windows, with Scoop, in a clone of your fork of [ScoopInstaller/Main](https://github.com/ScoopInstaller/Main):

```powershell
Copy-Item <supergateway checkout>\.package-manifests\scoop\supergateway.json bucket\
git add bucket\supergateway.json

# The bucket's own scripts; each already looks in bucket\.
.\bin\formatjson.ps1 supergateway      # must change nothing
.\bin\checkurls.ps1 supergateway
.\bin\checkhashes.ps1 supergateway
.\bin\checkver.ps1 supergateway        # finds 4.5.0, the latest release
.\bin\checkver.ps1 supergateway -ForceUpdate -Version 4.5.0
git diff --exit-code bucket\supergateway.json   # autoupdate made the same manifest
.\bin\test.ps1                         # the bucket's Pester tests (needs Pester and BuildHelpers)

scoop install .\bucket\supergateway.json
supergateway --version
scoop uninstall supergateway
```

The forced `checkver` rewrites the manifest the way Scoop's bot will for every later release; an empty `git diff` shows that it makes exactly the manifest being submitted.

Submit: commit `bucket/supergateway.json` and open a pull request to `ScoopInstaller/Main` titled `supergateway: Add version 4.5.0`, linking the accepted package request.

**After it is merged, nothing else is needed.** Scoop's own bot (Excavator) runs `checkver` on Main, sees each new GitHub release (never a prerelease) and updates the manifest with the hash from that release's `SHA256SUMS`.

## 4. homebrew-core

homebrew-core installs Node CLIs from npm, so its formula installs the npm package with `depends_on "node"`, as every npm formula there does, not the standalone executable. Homebrew builds and hosts its own bottles. Its `test do` block checks `--version`, then holds a real MCP exchange: the gateway starts a small stdio server on Homebrew's Node and answers an `initialize` over Streamable HTTP on localhost.

On a Mac (or Linux) with Homebrew:

```bash
# A local homebrew-core checkout, so the new formula can be installed from it.
export HOMEBREW_NO_INSTALL_FROM_API=1
brew tap --force homebrew/core
cp .package-manifests/homebrew-core/supergateway.rb "$(brew --repository homebrew/core)/Formula/s/supergateway.rb"

brew style homebrew/core/supergateway
brew audit --new --formula homebrew/core/supergateway
brew install --build-from-source homebrew/core/supergateway
brew test homebrew/core/supergateway
supergateway --version
brew uninstall homebrew/core/supergateway
```

If you have the tap installed, uninstall or keep it as you like; the full names above keep the two apart.

Submit: in your fork of [Homebrew/homebrew-core](https://github.com/Homebrew/homebrew-core), commit `Formula/s/supergateway.rb` with the message `supergateway 4.5.0 (new formula)` and open a pull request with that title. Homebrew's CI builds the bottles; answer its review until it is merged.

**After it is merged:** Homebrew's autobump normally opens the version bumps for npm formulae. If a release is not picked up within a few days, `brew bump-formula-pr supergateway --version 4.6.0` opens one.

## Channel health

`.github/workflows/channels.yaml` runs every day, and by hand from the Actions tab. For each place Supergateway is installed from — npm `latest`, the Docker Hub and GHCR tags every stable release moves (`latest`, `base`, `uvx`, `deno` and their Debian counterparts), the tap, and homebrew-core, winget and Scoop — it installs on a clean runner, checks that `--version` is npm's `latest`, and holds a real MCP session through it (`scripts/channel-check.mjs`).

- A channel gets some hours after a release to catch up (12 for the tap and the images, 72 for homebrew-core, winget and Scoop); within them, the version it serves is checked as it is.
- homebrew-core, winget and Scoop are skipped, with a message, until Supergateway is in them; so are the Debian image tags until a release has published them. Nothing needs changing when they arrive.
- A failing channel gets one open issue, titled `Channel health: <channel>` and labelled `channel-health`. Each later failure comments on it, and the first run where the channel passes again closes it.
