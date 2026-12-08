{{/* The name of every object: the release's, with the chart's added unless it already has it. */}}
{{- define "supergateway.fullname" -}}
{{- if contains .Chart.Name .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name .Chart.Name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{- define "supergateway.selectorLabels" -}}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "supergateway.labels" -}}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{ include "supergateway.selectorLabels" . }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end -}}

{{/* The config, checked for what the chart itself needs from it. */}}
{{- define "supergateway.config" -}}
{{- $servers := .Values.config.mcpServers -}}
{{- if not (and (kindIs "map" $servers) $servers) -}}
{{- fail "config.mcpServers is required: the Supergateway config file, with at least one server (see the chart's README)" -}}
{{- end -}}
{{- toPrettyJson .Values.config -}}
{{- end -}}

{{/* The port the gateway listens on: the config's, as the gateway reads it. */}}
{{- define "supergateway.port" -}}
{{- .Values.config.port | default 8000 | int -}}
{{- end -}}

{{/* The readiness probe's path: the config's first top-level health endpoint, if any. */}}
{{- define "supergateway.healthPath" -}}
{{- $endpoints := .Values.config.healthEndpoint -}}
{{- if kindIs "slice" $endpoints -}}
{{- first $endpoints -}}
{{- else if $endpoints -}}
{{- $endpoints -}}
{{- end -}}
{{- end -}}

{{/* "true" when a health endpoint may check an MCP server: then it is not the liveness probe. */}}
{{- define "supergateway.checksServer" -}}
{{- $checks := list .Values.config.healthCheck -}}
{{- range $server := .Values.config.mcpServers -}}
{{- if kindIs "map" $server -}}
{{- $checks = append $checks $server.healthCheck -}}
{{- end -}}
{{- end -}}
{{- if has "server" $checks -}}true{{- end -}}
{{- end -}}

{{- define "supergateway.image" -}}
{{- $tag := .Values.image.tag -}}
{{- if not $tag -}}
{{- $tag = .Chart.AppVersion -}}
{{- if ne .Values.image.variant "base" -}}
{{- $tag = printf "%s-%s" $tag .Values.image.variant -}}
{{- end -}}
{{- end -}}
{{- printf "%s:%s" .Values.image.repository $tag -}}
{{- end -}}

{{/* Where the API keys come from: the chart's Secret or one of the user's. */}}
{{- define "supergateway.apiKeySecret" -}}
{{- if and .Values.apiKey.keys .Values.apiKey.existingSecret -}}
{{- fail "Set apiKey.keys or apiKey.existingSecret, not both" -}}
{{- else if .Values.apiKey.existingSecret -}}
{{- .Values.apiKey.existingSecret -}}
{{- else if .Values.apiKey.keys -}}
{{- printf "%s-api-keys" (include "supergateway.fullname" .) -}}
{{- end -}}
{{- end -}}

{{/* "true" when OAuth sign-ins are kept on a volume. */}}
{{- define "supergateway.tokenStorage" -}}
{{- $storage := .Values.tokenStorage | default dict -}}
{{- if $storage.enabled -}}
{{- if and $storage.existingClaim $storage.volume -}}
{{- fail "Set tokenStorage.existingClaim or tokenStorage.volume, not both" -}}
{{- end -}}
true
{{- end -}}
{{- end -}}

{{/* The claim the chart makes for the token volume, unless given one or another volume. */}}
{{- define "supergateway.tokenClaim" -}}
{{- if and (include "supergateway.tokenStorage" .) (not .Values.tokenStorage.existingClaim) (not .Values.tokenStorage.volume) -}}
{{- printf "%s-tokens" (include "supergateway.fullname" .) -}}
{{- end -}}
{{- end -}}
