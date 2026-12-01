import { parseArgs } from 'node:util';
import { createClientFromConfig, parseEnv, resolveConfig } from './auth';
import { formatSummary, importFiles, retryingFetch } from './import';
import { login } from './login';

const USAGE = `Usage:
  kittennote login --env sandbox|prod
  kittennote import --env sandbox|prod [--notebook NAME] [--dry-run] FILE.enex...

Notes:
  login   Opens the browser to sign in; stores a refresh token in the macOS Keychain and caches
          the environment config in ~/.config/kittennote/{env}.json (needs AWS credentials once).
  import  One notebook per file (named after the file) unless --notebook is given. Safe to re-run:
          note ids are derived from the file, title and created date.
`;

export async function main(
  argv: string[],
  io: { log: (s: string) => void; error: (s: string) => void } = {
    log: console.log,
    error: console.error,
  },
): Promise<number> {
  const [command, ...rest] = argv;
  if (!command || command === '--help' || command === '-h' || command === 'help') {
    io.log(USAGE);
    return command ? 0 : 1;
  }
  try {
    if (command === 'login') {
      const { values } = parseArgs({ args: rest, options: { env: { type: 'string' } } });
      await login(parseEnv(values.env), { log: io.log });
      return 0;
    }
    if (command === 'import') {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          env: { type: 'string' },
          notebook: { type: 'string' },
          'dry-run': { type: 'boolean', default: false },
        },
      });
      if (positionals.length === 0) {
        io.error('No ENEX files given.\n');
        io.error(USAGE);
        return 2;
      }
      const dryRun = values['dry-run'] === true;
      let client: ReturnType<typeof createClientFromConfig> | undefined;
      if (!dryRun) {
        const env = parseEnv(values.env);
        const config = await resolveConfig(env);
        client = createClientFromConfig(config, { fetch: retryingFetch() });
      }
      const summary = await importFiles({
        client,
        files: positionals,
        notebook: values.notebook,
        dryRun,
        log: io.log,
      });
      io.log(formatSummary(summary, dryRun));
      return summary.totals.failed > 0 || summary.totals.parseErrors > 0 ? 1 : 0;
    }
    io.error(`Unknown command "${command}"\n`);
    io.error(USAGE);
    return 2;
  } catch (err) {
    io.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
