# Contributors

We appreciate all the amazing people who have contributed to making Libre WebUI better! 🎉

## Project Maintainers

- **[rob](https://github.com/kroonen)** - Maintainer
  - Core architecture and development
  - Backend infrastructure
  - Frontend development
  - Documentation and project management

## Community Contributors

- **[Rohit Babu](https://github.com/BabuBahir)** - Chat i18n and sidebar test coverage
  - Translated the hardcoded chat toast messages across all 25 locales (#192)
  - Playwright coverage for pinned chats and drag-and-drop foldering,
    including a native DragEvent harness for React's synthetic handlers (#194)
- **[ColumbusLabs](https://github.com/ColumbusLabs)** - Reverse proxy documentation
  - Troubleshooting guide for WebSocket streaming behind nginx, Caddy, and
    Traefik, verified against the actual ports and env vars (#195)
- **[ChornobukVV](https://github.com/ChornobukVV)** - Non-Latin filename report
  - Reported Ukrainian and Cyrillic filenames coming out garbled after upload,
    from a corporate deployment on 0.42.0 (#246, fixed in 0.46.3 via #250)
- **[Jatin Pandey](https://github.com/JayDev-27)** - Upload filename diagnosis
  - Traced the garbled names to Multer decoding multipart filenames as latin1
    (#246)
- **[gorgomannaro](https://github.com/gorgomannaro)** - Chat tool ideas
  - Suggested the switch that hides tool activity in chats (#258)
  - Suggested that the composer remember the tool selection (#259)
- **[AIVoiceDB](https://github.com/aivoicedb-dev)** - ElevenLabs voice report
  - Reported that the fixed ElevenLabs voice names had been retired and
    proposed reading voices from the account (#261)
- **[jm](https://github.com/jmoney7823956789378)** - Network Access Enhancement
  - Fixed `--host` flag functionality for development server
  - Implemented CORS support for private network IPs
  - Enhanced development workflow for network testing

## Sponsors

Thank you to everyone who supports Libre WebUI through
[GitHub Sponsors](https://github.com/sponsors/libre-webui)!

- **[ae-workteam](https://github.com/ae-workteam)** - Project champion, our first sponsor

## How to Contribute

We welcome contributions from everyone! Here are some ways you can help:

### 🐛 Bug Reports

- Found a bug? [Open an issue](https://github.com/libre-webui/libre-webui/issues/new)
- Please include steps to reproduce and your environment details

### 💡 Feature Requests

- Have an idea? [Start a discussion](https://github.com/libre-webui/libre-webui/discussions)
- Check existing issues to avoid duplicates

### 🔧 Code Contributions

1. Fork the repository
2. Create a feature branch from `dev` (`git checkout -b feature/amazing-feature dev`)
3. Make your changes
4. Add tests if applicable
5. Commit your changes (`git commit -m 'Add amazing feature'`)
   - Note: Git hooks will automatically format and lint your code
6. Push to your branch (`git push origin feature/amazing-feature`)
7. Open a Pull Request **against the `dev` branch**

### 📚 Documentation

- Improve existing docs
- Add new guides or tutorials
- Fix typos or unclear explanations

### 🧪 Testing

- Test new features
- Report compatibility issues
- Help with QA

## Contribution Guidelines

- **Submit PRs against the `dev` branch** (not `main`)
- Follow the existing code style (automatically enforced by git hooks)
- Write clear commit messages
- Add tests for new functionality
- Update documentation when needed
- Be respectful and constructive in discussions

### Code Formatting

- Git hooks automatically handle formatting and linting
- No manual formatting required - just commit your code!
- If hooks fail, fix the issues before committing

## Recognition

Contributors are recognized in the following ways:

- Listed in this CONTRIBUTORS.md file
- Mentioned in release notes for significant contributions
- Co-author attribution in commit messages
- Special thanks in project announcements

---

**Want to see your name here?** We'd love to have you contribute! Check out our [open issues](https://github.com/libre-webui/libre-webui/issues) or [join our discussions](https://github.com/libre-webui/libre-webui/discussions).

Thank you to everyone who has helped make Libre WebUI what it is today! 🙏
