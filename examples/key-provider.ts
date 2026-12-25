// Keys that are loaded when the application starts, and refreshed while it runs.
//
//   npx tsx --tsconfig examples/tsconfig.json examples/key-provider.ts
import 'reflect-metadata';
import { createEncryption, createKeyProvider, generateKey } from 'typeorm-encryption-decryption';
import { DataSource, Entity, PrimaryGeneratedColumn } from 'typeorm';

// Stands for a KMS, a vault or a secret manager. Your own code makes the call.
const secrets = { field: generateKey(), search: generateKey() };
const fetchSecret = async (name: keyof typeof secrets): Promise<string> => secrets[name];

const keyProvider = createKeyProvider({
  load: async () => ({
    keys: [{ id: 'k1', key: await fetchSecret('field') }],
    searchKey: await fetchSecret('search'),
  }),
  refreshInterval: 15 * 60 * 1000,
  onError: (error) => console.error('key refresh failed:', error),
});
const enc = createEncryption({ keyProvider });

@Entity('users')
class User {
  @PrimaryGeneratedColumn({ type: 'int' }) id!: number;
  @enc.Column({ searchable: true, normalize: false }) email!: string;
}

async function main(): Promise<void> {
  const dataSource = enc.protect(
    new DataSource({ type: 'sqljs', entities: [User], synchronize: true }),
  );
  // Before the first query, where your server starts:
  await keyProvider.ready();
  await dataSource.initialize();
  const users = dataSource.getRepository(User);
  await users.insert({ email: 'ada@example.com' });
  console.log(await users.findOneBy({ email: 'ada@example.com' }));
  keyProvider.close();
  await dataSource.destroy();
}
void main();
