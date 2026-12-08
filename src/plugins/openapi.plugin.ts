import swagger, { type SwaggerTransformObject } from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import type { FastifyPluginAsync } from 'fastify';
import fp from 'fastify-plugin';

import authGuard, { authGuardWithoutRefresh } from '@middlewares/auth.js';
import requireCaptcha from '@middlewares/requireCaptcha.js';
import requireMoneyManager, { moneyGuardKeys, moneyGuards } from '@middlewares/requireMoneyManager.js';
import requireNewsletterManager from '@middlewares/requireNewsletterManager.js';
import { isRateLimitFree } from '@helpers/rateLimitFree.js';

import { requiresCsrfToken } from './csrf.plugin.js';

import {
    openApiInfo,
    openApiSecuritySchemes,
    openApiServers,
    openApiTags,
} from '@config/openapi.js';

// Swagger generator drops every key placed next to $ref, including route examples.
// Wrap such references in allOf for documentation only, so examples reach the generated spec.
const keepExamplesNextToRef = (node: unknown): unknown => {
    if (typeof node !== 'object' || node === null) return node;

    const { $ref, ...rest } = node as Record<string, unknown>;

    if (typeof $ref !== 'string' || !Array.isArray(rest.examples)) return node;

    return { ...rest, allOf: [{ $ref }] };
};

const isSchemaNode = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

// A route that takes a multipart form besides its json body lists both media types, each with its
// own schema (a file field cannot be part of the json one). For documentation only: validation
// keeps the body schema of the route, a request with a form does not pass through it.
const withFormBody = (body: unknown, formSchemaId: string): unknown => ({
    content: {
        'application/json': { schema: keepExamplesNextToRef(body) },
        'multipart/form-data': { schema: { $ref: `${formSchemaId}#` } },
    },
});

// a route that takes only a form has no json body schema, its form is all there is
const formOnlyBody = (formSchemaId: string): unknown => ({
    content: {
        'multipart/form-data': { schema: { $ref: `${formSchemaId}#` } },
    },
});

// A schema, its references followed, holds a text of several languages: the field of one names
// the code it is refused with (textsInputSchema, src/schemas/textsFields.ts)
const holdsTexts = (
    node: unknown,
    getSchema: (schemaId: string) => unknown,
    seen = new Set<string>(),
): boolean => {
    if (Array.isArray(node)) return node.some((item) => holdsTexts(item, getSchema, seen));
    if (!isSchemaNode(node)) return false;
    if (typeof node.description === 'string' && node.description.includes('`TEXT_SHOP_LOCALE_REQUIRED`')) {
        return true;
    }
    if (typeof node.$ref === 'string') {
        const id = node.$ref.split('#')[0]!;
        if (id && !seen.has(id)) {
            seen.add(id);
            if (holdsTexts(getSchema(id), getSchema, seen)) return true;
        }
    }
    return Object.entries(node).some(
        ([key, value]) =>
            key !== 'examples' && typeof value === 'object' && holdsTexts(value, getSchema, seen),
    );
};

// Parameters are documented one by one, so a single example object is spread over its properties.
// The referenced schema is inlined for documentation only.
const spreadExampleOverParams = (
    node: unknown,
    getSchema: (schemaId: string) => unknown,
): unknown => {
    if (!isSchemaNode(node) || !Array.isArray(node.examples)) return node;

    const example: unknown = node.examples[0];
    const target = typeof node.$ref === 'string' ? getSchema(node.$ref.split('#')[0]) : node;

    if (!isSchemaNode(example) || !isSchemaNode(target) || !isSchemaNode(target.properties)) {
        return node;
    }

    return {
        ...Object.fromEntries(
            Object.entries(target).filter(([key]) => key !== '$id' && key !== 'examples'),
        ),
        properties: Object.fromEntries(
            Object.entries(target.properties).map(([name, property]) => [
                name,
                name in example && isSchemaNode(property)
                    ? keepExamplesNextToRef({ ...property, examples: [example[name]] })
                    : property,
            ]),
        ),
    };
};

type SecurityRequirement = { readonly [securityLabel: string]: readonly string[] };

// A route that changes data also needs the csrf header, next to whatever cookie it needs
const withCsrfToken = (security?: readonly SecurityRequirement[]): SecurityRequirement[] =>
    security?.length
        ? security.map((requirement) => ({ ...requirement, csrfTokenHeader: [] }))
        : [{ csrfTokenHeader: [] }];

// A refusal that comes from a shared part of a route, not from its own code
type Refusal = { status: string; code: string; text: string };

type RouteHandlers = {
    onRequest?: unknown;
    preValidation?: unknown;
    preHandler?: unknown;
    config?: { formBodySchema?: string; moneyList?: boolean };
};

const hooksOf = (route: RouteHandlers): unknown[] =>
    [route.onRequest, route.preValidation, route.preHandler].flat().filter(Boolean);

// validateId and requireRole mark the guards they build with what they check
const idParamOf = (hook: unknown): string | undefined => {
    const idParam = (hook as { idParam?: unknown } | null)?.idParam;
    return typeof hook === 'function' && typeof idParam === 'string' ? idParam : undefined;
};

const allowedRolesOf = (hook: unknown): readonly string[] | undefined => {
    const roles = (hook as { allowedRoles?: unknown } | null)?.allowedRoles;
    return typeof hook === 'function' && Array.isArray(roles) ? (roles as string[]) : undefined;
};

// What guards a route against the money (x-money-guard of the operation): "all" for a route of the
// money alone, the keys of the body its guard counts for a route that takes money among other things,
// none for a route without a guard of the money; and the roles it lets in (x-roles). The guard test of
// the fields of the money reads them (tests/integration/api/system/moneyFields.test.ts)
const moneyGuardOf = (route: RouteHandlers): 'all' | string[] | undefined => {
    const hooks = hooksOf(route);
    if (hooks.includes(requireMoneyManager)) return 'all';
    const keys = hooks.flatMap((hook) =>
        moneyGuards.has(hook as never) ? [...(moneyGuardKeys.get(hook as never) ?? [])] : [],
    );
    return hooks.some((hook) => moneyGuards.has(hook as never)) ? keys : undefined;
};

const rolesOf = (route: RouteHandlers): readonly string[] | undefined =>
    hooksOf(route).map(allowedRolesOf).find((roles) => roles !== undefined);

// The refusals of the parts every route is built from: its request schema, the body parser, the
// id and role guards, the session guard, the csrf check, the rate limit and the error handler.
// They are written here once instead of in every route schema, and the contract check of the
// integration tests (tests/helpers/contract.ts) holds every answer against them
const sharedRefusals = (
    url: string,
    schema: Record<string, unknown>,
    route: RouteHandlers,
    needsCsrf: boolean,
    // the form of the route carries files (a form of text fields does not)
    takesFiles: boolean,
    // the body or the form carries a text of several languages (textsInputSchema)
    takesTexts: boolean,
): Refusal[] => {
    const hooks = hooksOf(route);
    const refusals: Refusal[] = [];

    if (schema.body || schema.querystring || schema.params || schema.headers) {
        refusals.push({
            status: '400',
            code: 'VALIDATION_ERROR',
            text: 'the request does not match the schema of the route; `details` names every field that failed (in, field, message).',
        });
    }
    if (schema.body || schema.querystring || schema.params) {
        refusals.push({
            status: '400',
            code: 'TEXT_NUL_FORBIDDEN',
            text: 'a text of the json body, of the query or of a path parameter holds a NUL sign, which the database keeps in no text.',
        });
    }
    if (schema.params) {
        refusals.push(
            {
                status: '400',
                code: 'BAD_URL',
                text: 'a path parameter is no valid url component (a broken %-sign).',
            },
            { status: '414', code: 'URI_TOO_LONG', text: 'a path parameter is over 100 signs.' },
        );
    }
    if (schema.body) {
        refusals.push(
            { status: '400', code: 'BAD_REQUEST', text: 'the body is not valid json.' },
            { status: '413', code: 'PAYLOAD_TOO_LARGE', text: 'the json body is over 1 MB.' },
            {
                status: '415',
                code: 'UNSUPPORTED_MEDIA_TYPE',
                text: 'the body comes in a content type the route does not read.',
            },
        );
    }
    if (takesTexts) {
        refusals.push(
            {
                status: '400',
                code: 'TEXT_SHOP_LOCALE_REQUIRED',
                text: 'a text of several languages has no text in the language of the shop, or a change takes that language out (`details.locale`).',
            },
            {
                status: '400',
                code: 'SHOP_LOCALE_NOT_SET',
                text: 'root has not set the language of the shop yet (GET /api/shop-settings, `shopLocale` null), so no text of several languages is written.',
            },
            {
                status: '400',
                code: 'LOCALE_INVALID',
                text: 'a text names a language by what is no code of one, in a field of a form or in the value of a variant (`details.locale`); elsewhere in a json body it is VALIDATION_ERROR.',
            },
        );
    }
    for (const param of hooks.map(idParamOf).filter((name) => name !== undefined)) {
        refusals.push({
            status: '400',
            code: 'INVALID_ID_PARAM',
            text: `\`${param}\` is not a whole number from 1 to 2147483647.`,
        });
    }
    if (hooks.includes(authGuard)) {
        refusals.push(
            {
                status: '401',
                code: 'LOGIN_REQUIRED',
                text: 'the session cookies are not valid any more (an expired or closed session; for an admin or root also a role root took away or a deleted account, asked of the database at every request); log in again.',
            },
            {
                status: '503',
                code: 'AUTH_TEMPORARILY_UNAVAILABLE',
                text: 'the session could not be renewed right now, try again.',
            },
            {
                status: '401',
                code: 'ACCESS_TOKEN_EXPIRED',
                text: 'the access cookie of a customer names a role the account no longer has (root changed it) and the rights refused the request, or it is DELETE /api/users/me of an account root made an admin; renew the session with POST /api/auth/refresh, a role change closes the sessions, so the person logs in again.',
            },
        );
    }
    if (hooks.includes(authGuardWithoutRefresh)) {
        refusals.push(
            {
                status: '401',
                code: 'ACCESS_TOKEN_EXPIRED',
                text: 'the access cookie is missing or over while a session cookie is there, or the session of an admin or root is closed (its role, its account); renew the session with POST /api/auth/refresh and connect again.',
            },
            {
                status: '503',
                code: 'AUTH_TEMPORARILY_UNAVAILABLE',
                text: 'the session of an admin or root could not be checked right now, try again.',
            },
        );
    }
    for (const roles of hooks.map(allowedRolesOf).filter((list) => list !== undefined)) {
        refusals.push({
            status: '403',
            code: 'INSUFFICIENT_ROLE',
            text: `the route is for ${roles.join(', ')} only (a visitor without a login is GUEST).`,
        });
    }
    // the routes of the newsletters: root, or an admin whom root allowed, read from the database at
    // every request (a right root took away stops at once, in a session that is open too)
    if (hooks.includes(requireNewsletterManager)) {
        refusals.push({
            status: '403',
            code: 'NEWSLETTER_MANAGER_REQUIRED',
            text: 'the account may not run the newsletters: only root and an admin whom root allowed may (the profile tells it in `canManageNewsletters`); the right is checked in the database at every request, so one root took away stops at once.',
        });
    }
    // the routes of the money root alone had: root, or an admin whom root allowed to handle the money,
    // read from the database at every request (a right root took away stops at once)
    if (hooks.includes(requireMoneyManager) || hooks.some((hook) => moneyGuards.has(hook as never))) {
        refusals.push({
            status: '403',
            code: 'MONEY_MANAGER_REQUIRED',
            text: (hooks.includes(requireMoneyManager) ? '' : 'the request carries money of the shop (a price, a sale, a tax group, a cost) and ') + 'the account may not handle the money this way: only root and an admin whom root allowed may (the profile tells it in `canManageMoney`); the right is checked in the database at every request, so one root took away stops at once.',
        });
    }
    // the captcha of a form: the same two refusals on every route that has it
    if (hooks.includes(requireCaptcha)) {
        refusals.push(
            {
                status: '400',
                code: 'CAPTCHA_INVALID',
                text: 'the answer of the captcha in `captchaToken` is refused: wrong, expired or used before (an answer works once). Reset the widget and send the new answer with the request again; nothing was changed.',
            },
            {
                status: '503',
                code: 'CAPTCHA_UNAVAILABLE',
                text: 'the captcha could not be checked right now (its provider did not answer in time or failed, or the shop secret of the captcha is not taken); nothing was changed. Reset the widget and repeat the request with a new answer in a moment.',
            },
        );
    }
    if (needsCsrf) {
        refusals.push({
            status: '403',
            code: 'CSRF_TOKEN_INVALID',
            text: 'the x-csrf-token header is missing or does not match the csrf cookie; take a new token from GET /api/auth/csrf and repeat the request.',
        });
    }
    if (!isRateLimitFree(url)) {
        refusals.push({
            status: '429',
            code: 'RATE_LIMITED',
            text: 'too many requests from this address in a minute; the retry-after header tells how many seconds to wait.',
        });
    }
    // every transaction of the app goes through src/db/client.ts, which gives this answer
    if (url.startsWith('/api/')) {
        refusals.push({
            status: '409',
            code: 'RESOURCE_BUSY',
            text: 'the database was too busy for the request (a lock it could not take in time, or a transaction whose time ran out); nothing was changed, repeat the request.',
        });
    }
    // a check of the database a route of the orders gives no code of its own (src/helpers/orderCheckRefusal.ts)
    if (needsCsrf && /^\/api\/orders(\/|$)/.test(url)) {
        refusals.push({
            status: '409',
            code: 'ORDER_CHECK_FAILED',
            text: 'a check of the database refused the change (`details.check` names it); nothing was changed.',
        });
    }
    // the parts of a form are read one by one (src/helpers/formParts.ts)
    if (route.config?.formBodySchema) {
        refusals.push({
            status: '400',
            code: 'FORM_INVALID',
            text: 'the multipart form is cut off or broken (no closing boundary, a broken header of a part).',
        });
    }
    // a route with a form that has files takes image files, the file storage keeps them
    if (route.config?.formBodySchema && takesFiles) {
        refusals.push({
            status: '503',
            code: 'IMAGE_STORAGE_UNAVAILABLE',
            text: 'The file storage, which keeps the images, did not answer in time, could not be reached or failed; nothing was changed, repeat the request.',
        });
    }
    refusals.push({
        status: '500',
        code: 'INTERNAL_ERROR',
        text: 'an unexpected failure of the server; `reqId` of the answer finds it in the logs.',
    });

    return refusals;
};

// Each refusal goes into the description of its status next to the reasons of the route itself;
// a status the route does not list yet gets the common error answer
const withRefusals = (
    response: Record<string, unknown>,
    refusals: Refusal[],
): Record<string, unknown> => {
    const out: Record<string, unknown> = { ...response };

    for (const { status, code, text } of refusals) {
        const entry = out[status] as { description?: string } | undefined;
        const line = `${code}: ${text}`;

        if (!entry) {
            out[status] = { description: line, $ref: 'errorResponseSchema#' };
        } else if (!(entry.description ?? '').includes(code)) {
            out[status] = { ...entry, description: `${entry.description ?? ''} ${line}`.trim() };
        }
    }

    return out;
};

// Swagger UI runs in the browser, this function is copied into its page as source:
// a request that changes data first takes a csrf token, the same way the frontend does
const addCsrfToken = async (request: { method?: string; headers?: Record<string, string> }) => {
    const method = (request.method ?? 'GET').toUpperCase();
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) return request;

    const res = await fetch('/api/auth/csrf', { credentials: 'include' });
    const body = (await res.json()) as { csrfToken?: string };
    if (body.csrfToken) request.headers = { ...request.headers, 'x-csrf-token': body.csrfToken };

    return request;
};

// json schema (draft 7, the one the routes validate with) gives exclusiveMinimum and
// exclusiveMaximum as the bound itself, openapi 3.0 as a flag next to minimum and maximum: the
// document takes the form of 3.0, which its tools (clients built from it, test generators) read
const withOpenApi30Bounds = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(withOpenApi30Bounds);
    if (!node || typeof node !== 'object') return node;

    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node)) out[key] = withOpenApi30Bounds(value);
    for (const [flag, bound] of [
        ['exclusiveMinimum', 'minimum'],
        ['exclusiveMaximum', 'maximum'],
    ] as const) {
        if (typeof out[flag] === 'number') {
            out[bound] = out[flag];
            out[flag] = true;
        }
    }
    return out;
};

// Register OpenAPI specification and Swagger UI
const openApiPlugin: FastifyPluginAsync = async (app) => {
    // Register OpenAPI generator before API routes are registered
    await app.register(swagger, {
        openapi: {
            openapi: '3.0.3',

            info: openApiInfo,

            servers: [...openApiServers],

            tags: [...openApiTags],

            components: {
                securitySchemes: openApiSecuritySchemes,
            },
        },

        transformObject: (documentObject) =>
            withOpenApi30Bounds(
                'openapiObject' in documentObject
                    ? documentObject.openapiObject
                    : documentObject.swaggerObject,
            ) as ReturnType<SwaggerTransformObject>,

        // Adjust route schemas for documentation only, validation and serialization keep the originals
        transform: ({ schema, url, route }) => {
            if (!schema) return { schema, url };

            const getSchema = (schemaId: string) => app.getSchema(schemaId);
            const needsCsrf = [route.method]
                .flat()
                .some((method) => requiresCsrfToken(method, route.config));
            const ownResponse = (schema.response ?? {}) as Record<string, unknown>;
            const formSchema = route.config?.formBodySchema
                ? getSchema(route.config.formBodySchema)
                : undefined;
            const takesFiles = JSON.stringify(formSchema ?? {}).includes('"binary"');
            const takesTexts = [schema.body, formSchema].some((node) => holdsTexts(node, getSchema));
            const response = withRefusals(
                ownResponse,
                sharedRefusals(url, schema as Record<string, unknown>, route, needsCsrf, takesFiles, takesTexts),
            );

            return {
                url,
                schema: {
                    ...schema,
                    ...(moneyGuardOf(route) ? { 'x-money-guard': moneyGuardOf(route) } : {}),
                    ...(rolesOf(route) ? { 'x-roles': rolesOf(route) } : {}),
                    ...(route.config?.moneyList ? { 'x-money-list': true } : {}),
                    ...(needsCsrf ? { security: withCsrfToken(schema.security) } : {}),
                    ...(schema.params
                        ? { params: spreadExampleOverParams(schema.params, getSchema) }
                        : {}),
                    ...(schema.querystring
                        ? { querystring: spreadExampleOverParams(schema.querystring, getSchema) }
                        : {}),
                    ...(schema.headers
                        ? { headers: spreadExampleOverParams(schema.headers, getSchema) }
                        : {}),
                    ...(schema.body
                        ? {
                              body: route.config?.formBodySchema
                                  ? withFormBody(schema.body, route.config.formBodySchema)
                                  : keepExamplesNextToRef(schema.body),
                          }
                        : route.config?.formBodySchema
                          ? { body: formOnlyBody(route.config.formBodySchema) }
                          : {}),
                    response: Object.fromEntries(
                        Object.entries(response).map(([statusCode, node]) => [
                            statusCode,
                            keepExamplesNextToRef(node),
                        ]),
                    ),
                },
            };
        },
    });

    // Register Swagger UI page
    await app.register(swaggerUi, {
        routePrefix: '/documentation',

        uiConfig: {
            docExpansion: 'list',
            deepLinking: true,
            requestInterceptor: addCsrfToken,
        },
    });
};

// Export as fastify-plugin to avoid plugin encapsulation issues
export default fp(openApiPlugin, {
    name: 'openapi-plugin',
});