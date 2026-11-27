// Stands in for web/src/lib/db.ts (the app's IndexedDB) in the bundled
// command-line program: the app modules it shares (keys.ts, identity.ts)
// import the key-value helpers for their browser defaults, which the CLI
// never uses (its keys live in the encrypted state file, see client.ts).

const never = (): never => {
  throw new Error('no IndexedDB on the command line');
};

export const kvGet = async <T>(_key: string): Promise<T | undefined> => never();
export const kvSet = async (_key: string, _value: unknown): Promise<void> => never();
export const kvDel = async (_key: string): Promise<void> => never();
