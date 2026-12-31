/**
 * The TCP ports of this instance in the registry of used resources of js-controller 8: admin shows them, and other
 * instances of the host see that the ports are taken. io-package.json has `common.declareUsedResources` for this.
 *
 * It is only information for the user: without js-controller 8 nothing happens, and an error never stops the adapter.
 */

/** Feature a js-controller announces once it keeps the registry */
const USED_RESOURCES_FEATURE = 'CONTROLLER_USED_RESOURCES';

interface TcpPortData {
    port: number;
    bind: string;
}

/** The functions of js-controller 8, the types of older versions do not have them */
interface ResourcesAdapter {
    log: { debug(message: string): void };
    registerUsedResource?(type: 'tcpPort', data: TcpPortData): Promise<void>;
    freeUsedResource?(type: 'tcpPort', data: TcpPortData): Promise<void>;
    supportsFeature?(feature: string): boolean;
}

export class UsedPorts {
    private readonly adapter: ResourcesAdapter;
    /** Address of every registered port */
    private readonly registered = new Map<number, string>();
    /** One request after the other, so that a port that is closed right after it was opened does not stay registered */
    private queue: Promise<void> = Promise.resolve();

    public constructor(adapter: unknown) {
        this.adapter = adapter as ResourcesAdapter;
    }

    /** The port is open now. Returns at once, the host answers later. */
    public opened(port: number, bind: string): void {
        this.enqueue(`register port ${port}`, async () => {
            if (!this.registered.has(port)) {
                await this.adapter.registerUsedResource!('tcpPort', { port, bind });
                this.registered.set(port, bind);
            }
        });
    }

    /**
     * The port is closed, but the instance keeps running. Not needed when the instance stops: the host then marks
     * its ports as reserved by a stopped instance, which would be lost if they were freed.
     */
    public closed(port: number): void {
        this.enqueue(`free port ${port}`, async () => {
            const bind = this.registered.get(port);
            if (bind !== undefined) {
                this.registered.delete(port);
                await this.adapter.freeUsedResource!('tcpPort', { port, bind });
            }
        });
    }

    /** Resolves when all requests are answered, never rejects. For tests. */
    public get settled(): Promise<void> {
        return this.queue;
    }

    private enqueue(what: string, request: () => Promise<void>): void {
        this.queue = this.queue
            .then(() => (this.supported() ? request() : undefined))
            .catch(e => this.adapter.log.debug(`Used resources: cannot ${what}: ${(e as Error).message}`));
    }

    /** A js-controller without the registry never answers, every request would wait for the timeout */
    private supported(): boolean {
        const a = this.adapter;
        return (
            typeof a.registerUsedResource === 'function' &&
            typeof a.freeUsedResource === 'function' &&
            !!a.supportsFeature?.(USED_RESOURCES_FEATURE)
        );
    }
}
