import type { Server } from 'node:http';

export function resolvePortAndHost(): { port: number; host: string };
export function startFresnelServer(port?: number, host?: string): Server;
export function handleFresnelRequest(req: any, res: any): Promise<void>;
export function handleFresnelApiRequest(req: any, res: any): Promise<boolean>;
