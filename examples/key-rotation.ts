// Changing the encryption key without downtime: add the new key, write the
// old values again, check, remove the old key.
//
//   npx tsx --tsconfig examples/tsconfig.json examples/key-rotation.ts
import 'reflect-metadata';
import {
  createEncryption,
  createKeyProvider,
  encryptionStatus,
  generateKey,
  reencrypt,
} from 'typeorm-encryption-decryption';
import { DataSource, Entity, PrimaryGeneratedColumn } from 'typeorm';

const oldKey = { id: '2026', key: generateKey() };
const newKey = { id: '2027', key: generateKey() };

// With "keys: [...]", each step below is a deployment. A key provider can do
// it while the process runs, which is also handy for an example.
let keys = [oldKey];
const keyProvider = createKeyProvider({ load: () => ({ keys }) });
const enc = createEncryption({ keyProvider });

@Entity('patients')
class Patient {
  @PrimaryGeneratedColumn({ type: 'int' }) id!: number;
  @enc.Column() diagnosis!: string;
}

async function main(): Promise<void> {
  const dataSource = enc.protect(
    new DataSource({ type: 'sqljs', entities: [Patient], synchronize: true }),
  );
  await keyProvider.ready();
  await dataSource.initialize();
  const patients = dataSource.getRepository(Patient);
  await patients.insert([{ diagnosis: 'flu' }, { diagnosis: 'fracture' }]);

  // 1. The new key first. It encrypts; both decrypt.
  keys = [newKey, oldKey];
  await keyProvider.refresh();
  await patients.insert({ diagnosis: 'migraine' });
  console.log('keys in use:', (await encryptionStatus(dataSource, Patient)).diagnosis.keys);

  // 2. Write the old values again. Safe while the application runs.
  const result = await reencrypt(dataSource, Patient, {
    onProgress: ({ scanned }) => console.log('rows:', scanned),
  });
  console.log('written again:', result.updated);

  // 3. Check that nothing uses the old key, then remove it.
  console.log('keys in use:', (await encryptionStatus(dataSource, Patient)).diagnosis.keys);
  keys = [newKey];
  await keyProvider.refresh();
  console.log((await patients.find()).map(({ diagnosis }) => diagnosis));
  keyProvider.close();
  await dataSource.destroy();
}
void main();
