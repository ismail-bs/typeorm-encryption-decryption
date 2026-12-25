// Encrypted columns: write, read, search, unique values, and queries that are refused.
//
//   npx tsx --tsconfig examples/tsconfig.json examples/basic.ts
import 'reflect-metadata';
import { createEncryption, generateKey } from 'typeorm-encryption-decryption';
import { Column, DataSource, Entity, In, Like, PrimaryGeneratedColumn } from 'typeorm';

const enc = createEncryption({
  // In an application: keys from the environment or a secret manager.
  keys: [{ id: 'k1', key: generateKey() }],
  searchKey: generateKey(),
});

@Entity('users')
class User {
  @PrimaryGeneratedColumn({ type: 'int' }) id!: number;
  @Column({ type: 'varchar' }) name!: string;
  @enc.Column({ unique: true, normalize: (email: string) => email.trim().toLowerCase() })
  email!: string;
  @enc.Column({ nullable: true }) ssn!: string | null;
}

async function main(): Promise<void> {
  // SQLite in memory, so that the example needs no server.
  const dataSource = enc.protect(
    new DataSource({ type: 'sqljs', entities: [User], synchronize: true }),
  );
  await dataSource.initialize();
  const users = dataSource.getRepository(User);

  await users.save([
    { name: 'Ada', email: 'Ada@example.com', ssn: '000-00-0000' },
    { name: 'Bob', email: 'bob@example.com' },
  ]);

  const ada = await users.findOneByOrFail({ email: 'ada@example.com' });
  console.log('found:', ada.name, ada.email, ada.ssn);
  console.log('both:', await users.countBy({ email: In(['ada@example.com', 'bob@example.com']) }));

  const [stored] = await dataSource.query('SELECT email FROM users WHERE id = 1');
  console.log('stored:', `${stored.email.slice(0, 24)}…`);

  // The database cannot do this with encrypted text: an error, not an empty list.
  await users.findBy({ email: Like('ada%') }).catch((error) => console.log(error.message));
  await users
    .insert({ name: 'Eve', email: 'ADA@example.com' })
    .catch(() => console.log('unique: the email is already there'));
  await dataSource.destroy();
}
void main();
