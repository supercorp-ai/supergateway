variable "VERSION" {
  default = "DEV"
}

variable "CHANNEL" {
  default = "next"
  validation {
    condition = contains(["latest", "next"], CHANNEL)
    error_message = "CHANNEL must be latest or next."
  }
}

variable "PACKAGE_SHA256" {
  default = ""
}

target "common" {
  args = { VERSION = VERSION, PACKAGE_SHA256 = PACKAGE_SHA256 }
  context   = "."
  platforms = ["linux/amd64", "linux/arm64"]
  # Stored beside each image in the attestation entries the index already has.
  # Full provenance is what the publish workflow already produced (spelled
  # out so it cannot silently drop to minimal); the SBOM of every package
  # inside is new. A pull or run never fetches them; the image is unchanged.
  attest = ["type=provenance,mode=max", "type=sbom"]
}

group "default" {
  targets = ["base", "uvx", "deno", "debian", "uvx-debian", "deno-debian"]
}

# The release publishes these one after the other, so a Debian build that
# fails (an apt mirror, a base image) cannot stop or cut short the Alpine
# images everyone already pulls.
group "alpine-images" {
  targets = ["base", "uvx", "deno"]
}

group "debian-images" {
  targets = ["debian", "uvx-debian", "deno-debian"]
}

target "base" {
  inherits   = ["common"]
  dockerfile = "docker/base.Dockerfile"
  tags = concat([
    "supercorp/supergateway:${CHANNEL}",
    "supercorp/supergateway:${VERSION}",
    "ghcr.io/supercorp-ai/supergateway:${CHANNEL}",
    "ghcr.io/supercorp-ai/supergateway:${VERSION}"
  ], CHANNEL == "latest" ? [
    "supercorp/supergateway:base",
    "ghcr.io/supercorp-ai/supergateway:base"
  ] : [])
}

target "uvx" {
  inherits   = ["common"]
  depends_on  = ["base"]
  dockerfile = "docker/uvx.Dockerfile"
  contexts = { base = "target:base" }
  tags = [
    "supercorp/supergateway:${CHANNEL == "latest" ? "uvx" : "next-uvx"}",
    "supercorp/supergateway:${VERSION}-uvx",
    "ghcr.io/supercorp-ai/supergateway:${CHANNEL == "latest" ? "uvx" : "next-uvx"}",
    "ghcr.io/supercorp-ai/supergateway:${VERSION}-uvx"
  ]
}

target "deno" {
  inherits   = ["common"]
  depends_on  = ["base"]
  dockerfile = "docker/deno.Dockerfile"
  contexts = { base = "target:base" }
  tags = [
    "supercorp/supergateway:${CHANNEL == "latest" ? "deno" : "next-deno"}",
    "supercorp/supergateway:${VERSION}-deno",
    "ghcr.io/supercorp-ai/supergateway:${CHANNEL == "latest" ? "deno" : "next-deno"}",
    "ghcr.io/supercorp-ai/supergateway:${VERSION}-deno"
  ]
}

# The same three on Debian (glibc), for servers with glibc-only native builds.
# Tags of their own: the Alpine images above stay the default, unchanged.
target "debian" {
  inherits   = ["common"]
  dockerfile = "docker/debian.Dockerfile"
  tags = [
    "supercorp/supergateway:${CHANNEL == "latest" ? "debian" : "next-debian"}",
    "supercorp/supergateway:${VERSION}-debian",
    "ghcr.io/supercorp-ai/supergateway:${CHANNEL == "latest" ? "debian" : "next-debian"}",
    "ghcr.io/supercorp-ai/supergateway:${VERSION}-debian"
  ]
}

target "uvx-debian" {
  inherits   = ["common"]
  depends_on  = ["debian"]
  dockerfile = "docker/uvx-debian.Dockerfile"
  contexts = { base = "target:debian" }
  tags = [
    "supercorp/supergateway:${CHANNEL == "latest" ? "uvx-debian" : "next-uvx-debian"}",
    "supercorp/supergateway:${VERSION}-uvx-debian",
    "ghcr.io/supercorp-ai/supergateway:${CHANNEL == "latest" ? "uvx-debian" : "next-uvx-debian"}",
    "ghcr.io/supercorp-ai/supergateway:${VERSION}-uvx-debian"
  ]
}

target "deno-debian" {
  inherits   = ["common"]
  depends_on  = ["debian"]
  dockerfile = "docker/deno-debian.Dockerfile"
  contexts = { base = "target:debian" }
  tags = [
    "supercorp/supergateway:${CHANNEL == "latest" ? "deno-debian" : "next-deno-debian"}",
    "supercorp/supergateway:${VERSION}-deno-debian",
    "ghcr.io/supercorp-ai/supergateway:${CHANNEL == "latest" ? "deno-debian" : "next-deno-debian"}",
    "ghcr.io/supercorp-ai/supergateway:${VERSION}-deno-debian"
  ]
}
