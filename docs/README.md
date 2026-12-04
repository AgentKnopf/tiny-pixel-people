# Documentation

Start with the [README](../README.md) for the one-command quick start.

## For players

- [User guide](user-guide.md): how to play.
- [Troubleshooting](troubleshooting.md): when something doesn't work.
- [Observer API](observer-api.md): follow the village from another program (read-only JSON).
- [Influence API](influence-api.md): nudge the village from another program (opt-in, needs a
  token).
- [Release notes](release-notes.md): what changed.

## Setup

- [Installation](setup/installation.md): requirements, install, start and update.
- [Ollama setup](setup/ollama.md): run local models, and which model fits your machine.
- [Providers](setup/providers.md): OpenAI-compatible servers (OpenAI, LM Studio, vLLM, llama.cpp,
  OpenRouter, Groq), Anthropic and Gemini, with API keys in environment variables.
- [Performance and slow hardware](setup/performance.md): models and settings for CPU-only
  machines, and what the stats card numbers mean.
- [Configuration reference](setup/configuration.md): every config key, default and environment
  variable.

## For developers

- [Observer API](observer-api.md): the read-only HTTP API for following the village from another
  program.
- [Influence API](influence-api.md): the opt-in HTTP API that adds rumours, notes, events,
  thoughts and rain, with its status codes, limits and log.
- [Architecture](architecture.md): how the parts fit together.
- [Acceptance tests](acceptance.md): the automated suite and the live check against a real model.
- [Specs](spec/): the original spec with the binding decisions, the technical spec (v1 and the v2
  expansion) and the visual style guide.
- [Art](art/README.md): how the pixel art is generated and laid out.
- [Reference](reference/README.md): the reference video and key frames.
