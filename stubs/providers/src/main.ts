import { createProviders } from './providers.js';

const port = Number(process.env.PORT ?? 4000);
createProviders().listen(port, () => console.log(JSON.stringify({ msg: `provider stubs listening on ${port}` })));
