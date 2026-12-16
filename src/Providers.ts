import * as Provider from "alchemy/Provider"

/** The collection the host resources register in. */
export class Providers extends Provider.ProviderCollection<Providers>()("Host") {}
