### Fixed
- On herdr-core, an agent started in a new terminal whose login shell is slow to load (conda, oh-my-zsh)
  no longer fails with "MCP config file not found": a program the shell runs while it loads is no longer
  taken for the agent ending, so its files are kept until it starts.
