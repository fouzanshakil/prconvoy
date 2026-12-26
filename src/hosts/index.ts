import * as github from '../github/api';
import * as azure from './azure';
import * as bitbucket from './bitbucket';
import * as bitbucketServer from './bitbucketServer';
import * as gitea from './gitea';
import * as gitlab from './gitlab';
import type { Client } from './http';
import type { HostApi } from './types';

const HOSTS: Record<Client['kind'], HostApi<any>> = { github, gitlab, bitbucket, 'bitbucket-server': bitbucketServer, gitea, azure };
const on = <K extends keyof HostApi<Client>>(name: K) => ((c: Client, ...rest: unknown[]) => (HOSTS[c.kind][name] as (...a: unknown[]) => unknown)(c, ...rest)) as HostApi<Client>[K];

export const repoAccess = on('repoAccess'), findPullRequests = on('findPullRequests'), readPullRequest = on('readPullRequest'), readDetails = on('readDetails'), readCommit = on('readCommit'),
  readFile = on('readFile'), submitReview = on('submitReview'), addComment = on('addComment'), merge = on('merge'), readRemoteState = on('readRemoteState'), createPull = on('createPull'),
  readBody = on('readBody'), writeBody = on('writeBody');
export * from './types';
export { type Client, type ClientOptions, HostError } from './http';
