async function hang() {
  await new Promise(() => {});
}
async function test() {
  const started = Date.now();
  try {
    await Promise.race([
      hang(),
      Bun.sleep(200).then(() => { throw new Error('deadline'); }),
    ]);
  } catch (e) {
    console.log('caught', e.message, Date.now() - started);
    process.exit(0);
  }
  console.log('no catch');
  process.exit(1);
}
test();
