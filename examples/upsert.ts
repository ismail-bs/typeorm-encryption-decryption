// Insert or update by an encrypted, unique column.
//
//   npx tsx --tsconfig examples/tsconfig.json examples/upsert.ts
import 'reflect-metadata';
import { createEncryption, generateKey } from 'typeorm-encryption-decryption';
import { DataSource, Entity, PrimaryGeneratedColumn } from 'typeorm';

const enc = createEncryption({
  keys: [{ id: 'k1', key: generateKey() }],
  searchKey: generateKey(),
});

@Entity('contacts')
class Contact {
  @PrimaryGeneratedColumn({ type: 'int' }) id!: number;
  @enc.Column({ unique: true, normalize: false }) email!: string;
  @enc.Column() phone!: string;
}

async function main(): Promise<void> {
  const dataSource = enc.protect(
    new DataSource({ type: 'sqljs', entities: [Contact], synchronize: true }),
  );
  await dataSource.initialize();
  const contacts = dataSource.getRepository(Contact);

  await contacts.upsert({ email: 'ada@example.com', phone: '1' }, ['email']);
  await contacts.upsert(
    [
      { email: 'ada@example.com', phone: '2' }, // the same person: updated
      { email: 'bob@example.com', phone: '3' },
    ],
    ['email'],
  );
  console.log(await contacts.find({ order: { id: 'ASC' } }));
  await dataSource.destroy();
}
void main();
