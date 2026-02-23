import { google } from 'googleapis';
import { logger } from './logger.js';

// Utility function to sleep
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

// Utility function with retry logic for rate limit handling
async function withRetriesOnRateLimit(asyncFn, maxRetries = 3) {
    let lastError;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
            return await asyncFn();
        } catch (error) {
            lastError = error;
            const isRateLimit = error?.response?.status === 429 || 
                              error?.message?.includes('Resource exhausted') ||
                              error?.message?.includes('rateLimitExceeded');
            
            if (isRateLimit && attempt < maxRetries) {
                // Exponential backoff: 2s, 4s, 8s
                const delayMs = Math.pow(2, attempt + 1) * 1000;
                logger.warn(`Rate limit detectado. Reintentando en ${delayMs}ms... (intento ${attempt + 1}/${maxRetries})`);
                await sleep(delayMs);
            } else if (isRateLimit) {
                throw new Error(`Rate limit exceeded after ${maxRetries} retries`);
            } else {
                throw error;
            }
        }
    }
    throw lastError;
}

export class GtmService {
    constructor(auth) {
        this.auth = auth;
        this.tagmanager = google.tagmanager({ version: 'v2', auth });
    }

    /**
     * Lists all GTM accounts the user has access to.
     */
    async listAccounts() {
        logger.info('Llamando a tagmanager.accounts.list()');
        try {
            const res = await this.tagmanager.accounts.list();
            const accounts = res.data.account || [];
            logger.apiResponse('listAccounts', { total: accounts.length, accounts });
            return accounts;
        } catch (error) {
            logger.apiError('listAccounts', error);
            console.error('Error al listar cuentas:', error.message);
            throw error;
        }
    }

    /**
     * Lists containers for a given account.
     * @param {string} accountPath Format: accounts/{accountId}
     */
    async listContainers(accountPath) {
        logger.info(`Llamando a listContainers para: ${accountPath}`);
        try {
            const res = await this.tagmanager.accounts.containers.list({ parent: accountPath });
            const containers = res.data.container || [];
            logger.apiResponse('listContainers', { accountPath, total: containers.length, containers });
            return containers;
        } catch (error) {
            logger.apiError('listContainers', error);
            console.error('Error al listar contenedores:', error.message);
            throw error;
        }
    }

    /**
     * Gets default workspace for a container.
     * @param {string} containerPath Format: accounts/{accountId}/containers/{containerId}
     */
    async getDefaultWorkspace(containerPath) {
        logger.info(`Llamando a getDefaultWorkspace para: ${containerPath}`);
        try {
            const res = await this.tagmanager.accounts.containers.workspaces.list({ parent: containerPath });
            const workspaces = res.data.workspace || [];
            logger.apiResponse('getDefaultWorkspace', { containerPath, total: workspaces.length, workspaces });
            const ws = workspaces.find(w => w.name === 'Default Workspace') || workspaces[0];
            logger.info(`Workspace seleccionado: ${ws?.name} (${ws?.path})`);
            return ws;
        } catch (error) {
            logger.apiError('getDefaultWorkspace', error);
            console.error('Error al obtener workspace:', error.message);
            throw error;
        }
    }

    /**
     * Creates a new workspace in a container.
     * @param {string} containerPath Format: accounts/{accountId}/containers/{containerId}
     * @param {string} name Name of the new workspace
     */
    async createWorkspace(containerPath, name) {
        logger.info(`Creando workspace "${name}" en: ${containerPath}`);
        try {
            const res = await withRetriesOnRateLimit(async () => {
                return await this.tagmanager.accounts.containers.workspaces.create({
                    parent: containerPath,
                    requestBody: {
                        name: name,
                        description: `Importado automáticamente por GTM-importer el ${new Date().toLocaleString()}`
                    }
                });
            });
            logger.apiResponse('createWorkspace', res.data);
            return res.data;
        } catch (error) {
            logger.apiError('createWorkspace', error);
            console.error('Error al crear workspace:', error.message);
            throw error;
        }
    }

    /**
     * Lists all tags in a workspace.
     */
    async listTags(workspacePath) {
        logger.info(`Llamando a listTags para: ${workspacePath}`);
        try {
            const res = await this.tagmanager.accounts.containers.workspaces.tags.list({ parent: workspacePath });
            const tags = res.data.tag || [];
            logger.apiResponse('listTags', { workspacePath, total: tags.length, tags });
            return tags;
        } catch (error) {
            logger.apiError('listTags', error);
            console.error('Error al listar etiquetas:', error.message);
            throw error;
        }
    }

    /**
     * Lists all triggers in a workspace.
     */
    async listTriggers(workspacePath) {
        logger.info(`Llamando a listTriggers para: ${workspacePath}`);
        try {
            const res = await this.tagmanager.accounts.containers.workspaces.triggers.list({ parent: workspacePath });
            const triggers = res.data.trigger || [];
            logger.apiResponse('listTriggers', { workspacePath, total: triggers.length, triggers });
            return triggers;
        } catch (error) {
            logger.apiError('listTriggers', error);
            console.error('Error al listar activadores:', error.message);
            throw error;
        }
    }

    /**
     * Lists all variables in a workspace.
     */
    async listVariables(workspacePath) {
        logger.info(`Llamando a listVariables para: ${workspacePath}`);
        try {
            const res = await this.tagmanager.accounts.containers.workspaces.variables.list({ parent: workspacePath });
            const variables = res.data.variable || [];
            logger.apiResponse('listVariables', { workspacePath, total: variables.length, variables });
            return variables;
        } catch (error) {
            logger.apiError('listVariables', error);
            console.error('Error al listar variables:', error.message);
            throw error;
        }
    }

    /**
     * Imports a container configuration into a workspace.
     * Uses the workspace.containers.import method which applies the container version to the specified workspace.
     * @param {string} workspacePath Format: accounts/{accountId}/containers/{containerId}/workspaces/{workspaceId}
     * @param {Object} containerConfig The container configuration to import
     * @param {string} importMode Import mode: 'merge' or 'overwrite'
     * @param {string} conflictStrategy Conflict strategy: 'overwrite' or 'do_not_overwrite'
     */
    async importContainer(workspacePath, containerConfig, importMode = 'merge', conflictStrategy = 'overwrite') {
        logger.info(`Importando contenedor en: ${workspacePath} | modo=${importMode} | conflicto=${conflictStrategy}`);
        try {
            // Extract containerVersion from containerConfig
            let containerVersion = containerConfig;
            if (containerConfig.containerVersion) {
                containerVersion = containerConfig.containerVersion;
            }

            // Use the tagmanager library method: accounts().containers().import()
            // This method accepts the container path (without workspace) and the configuration
            const containerPathMatch = workspacePath.match(/^(accounts\/\d+\/containers\/\d+)/);
            if (!containerPathMatch) {
                throw new Error('Invalid workspace path format');
            }
            const containerPath = containerPathMatch[1];

            const res = await withRetriesOnRateLimit(async () => {
                return await this.tagmanager.accounts.containers.import({
                    parent: containerPath,
                    requestBody: {
                        containerVersion: containerVersion,
                        importMode: importMode,
                        conflictStrategy: conflictStrategy
                    }
                });
            });

            logger.apiResponse('importContainer', res.data);
            return res.data;
        } catch (error) {
            logger.apiError('importContainer', error);
            console.error('Error al importar contenedor:', error.response?.data?.error?.message || error.message);
            throw error;
        }
    }
}
