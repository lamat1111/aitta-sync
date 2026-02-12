FROM node:20
RUN npm install -g @anthropic-ai/claude-code@latest
USER node
WORKDIR /workspace
# GSD will be installed locally in the repo's .claude folder on first run
