import { core } from './core';
import { database } from './database';
import { auth } from './auth';
import { storage } from './storage';
import { realtime } from './realtime';

export const ptBR = { ...core, database, auth, storage, realtime };
