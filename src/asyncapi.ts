import type { OpenAPIV3, OpenAPIV3_1 } from 'openapi-types'

import {
	capitalize,
	SCHEMA_ARRAY_KEYS,
	SCHEMA_OBJECT_MAP_KEYS,
	SCHEMA_OR_BOOL_KEYS,
	type toOpenAPISchema
} from './openapi'
import type { ElysiaOpenAPIConfig, OpenAPIVersion } from './types'

type Documentation = NonNullable<ElysiaOpenAPIConfig['documentation']> & {
	info: OpenAPIV3_1.InfoObject
}

type AsyncAPISchema = OpenAPIV3.SchemaObject | OpenAPIV3.ReferenceObject

const serverRegex = /^(\w+):\/\/([^/]+)(\/.*)?$/
const pathParamRegex = /{([^}]+)}/g
const schemaRefRegex = /"#\/components\/schemas\/([^"/]+)/g
const modelRefRegex = /^#\/components\/schemas\/([^/]+)$/
const componentRefRegex =
	/^#\/components\/(parameters|requestBodies|responses|securitySchemes)\/([^/]+)$/

// AsyncAPI reads JSON Schema, where `discriminator` is the name of a property.
// OpenAPI 3.0 has `nullable` and boolean exclusive limits, JSON Schema doesn't
const convertSchema = (value: unknown, isOpenAPI30: boolean): unknown => {
	if (Array.isArray(value))
		return value.map((item) => convertSchema(item, isOpenAPI30))
	if (!value || typeof value !== 'object') return value

	const { nullable, ...schema } = value as Record<string, unknown>

	for (const [key, child] of Object.entries(schema)) {
		if (SCHEMA_ARRAY_KEYS.has(key) || SCHEMA_OR_BOOL_KEYS.has(key))
			schema[key] = convertSchema(child, isOpenAPI30)

		if (SCHEMA_OBJECT_MAP_KEYS.has(key))
			schema[key] = Object.fromEntries(
				Object.entries(child ?? {}).map(([name, item]) => [
					name,
					convertSchema(item, isOpenAPI30)
				])
			)
	}

	const { discriminator } = schema
	if (
		discriminator &&
		typeof discriminator === 'object' &&
		'propertyName' in discriminator
	)
		schema.discriminator = discriminator.propertyName

	if (!isOpenAPI30) return schema

	for (const [limit, exclusive] of [
		['minimum', 'exclusiveMinimum'],
		['maximum', 'exclusiveMaximum']
	]) {
		if (typeof schema[exclusive] !== 'boolean') continue

		if (schema[exclusive]) {
			schema[exclusive] = schema[limit]
			delete schema[limit]
		} else delete schema[exclusive]
	}

	const types = [schema.type].flat()
	const alternatives = [schema.anyOf, schema.oneOf].flat() as (
		OpenAPIV3_1.SchemaObject | undefined
	)[]
	const allowsNull =
		types.includes('null') || alternatives.some((x) => x?.type === 'null')

	if (nullable !== true || allowsNull) return schema
	if (schema.type) return { ...schema, type: [...types, 'null'] }

	return { title: schema.title, anyOf: [schema, { type: 'null' }] }
}

const describeSecurity = (
	requirements: OpenAPIV3.SecurityRequirementObject[] = []
) => {
	const alternatives = requirements.map(Object.keys)
	if (alternatives.every((names) => names.length === 1)) return

	return `Authentication: ${alternatives
		.map(
			(names) =>
				names.map((name) => `\`${name}\``).join(' and ') || 'none'
		)
		.join(', or ')}`
}

const mapSecurityScheme = (
	scheme: OpenAPIV3_1.ReferenceObject | OpenAPIV3_1.SecuritySchemeObject
) => {
	if ('$ref' in scheme) return scheme

	if (scheme.type === 'apiKey') return { ...scheme, type: 'httpApiKey' }
	// `openapi-types` has no `mutualTLS`
	if ((scheme.type as string) === 'mutualTLS')
		return { ...scheme, type: 'X509' }
	if (scheme.type !== 'oauth2') return scheme

	const flows: Record<string, unknown> = {}
	for (const [name, { scopes, ...flow }] of Object.entries(scheme.flows))
		flows[name] = { ...flow, availableScopes: scopes }

	return { ...scheme, flows }
}

const parseServer = ({
	url,
	description,
	variables
}: OpenAPIV3.ServerObject) => {
	const [, protocol, host, pathname] = url.match(serverRegex) ?? []
	if (!host) return

	return {
		host,
		protocol: protocol === 'https' || protocol === 'wss' ? 'wss' : 'ws',
		pathname: pathname === '/' ? undefined : pathname,
		description,
		variables
	}
}

const getContentSchema = (body?: object) =>
	Object.values(
		(body as OpenAPIV3.ResponseObject | undefined)?.content ?? {}
	)[0]?.schema

const getBinding = (
	parameters: OpenAPIV3.ParameterObject[],
	location: 'query' | 'header',
	toSchemaObject: (schema: unknown) => AsyncAPISchema | undefined
) => {
	const properties: Record<string, unknown> = {}
	const required: string[] = []

	for (const parameter of parameters) {
		if (parameter.in !== location) continue

		properties[parameter.name] = toSchemaObject(parameter.schema)
		if (parameter.required) required.push(parameter.name)
	}

	if (!Object.keys(properties).length) return

	return { type: 'object', properties, required }
}

export function createAsyncAPISchema(
	{ paths, components: { schemas } }: ReturnType<typeof toOpenAPISchema>,
	{
		info: { summary, license, ...info },
		servers = [],
		tags,
		security,
		components
	}: Documentation,
	openapiVersion: OpenAPIVersion
) {
	const securitySchemes: Record<
		string,
		ReturnType<typeof mapSecurityScheme>
	> = Object.create(null)
	for (const [name, scheme] of Object.entries(
		components?.securitySchemes ?? {}
	))
		securitySchemes[name] = mapSecurityScheme(scheme)

	const resolveReference = <T extends object>(
		value: T | OpenAPIV3.ReferenceObject | undefined,
		seen = new Set<string>()
	): T | undefined => {
		if (!value || !('$ref' in value)) return value

		const [, type, name] = value.$ref.match(componentRefRegex) ?? []
		if (!type || seen.has(value.$ref)) return

		return resolveReference<T>(
			(components as Record<string, any> | undefined)?.[type]?.[name],
			seen.add(value.$ref)
		)
	}

	const getSecurityEntry = ([name, scopes]: [string, string[]]) => {
		const $ref = `#/components/securitySchemes/${name}`
		const source = resolveReference<OpenAPIV3_1.SecuritySchemeObject>({
			$ref
		})
		const scheme = source && mapSecurityScheme(source)

		// a `$ref` can't carry the scopes that a route needs
		return scopes.length &&
			scheme &&
			'type' in scheme &&
			(scheme.type === 'oauth2' || scheme.type === 'openIdConnect')
			? { ...scheme, scopes }
			: { $ref }
	}

	// AsyncAPI needs one scheme of the list, it can't make the list optional
	const getSecurity = (
		requirements?: OpenAPIV3.SecurityRequirementObject[]
	) =>
		requirements?.some((x) => !Object.keys(x).length)
			? []
			: requirements
					?.flatMap((x) => Object.entries(x))
					.filter(([name]) => name in securitySchemes)
					.map(getSecurityEntry)

	const isOpenAPI30 = openapiVersion.startsWith('3.0.')

	const toSchemaObject = (schema: unknown): AsyncAPISchema | undefined => {
		// JSON Schema allows a boolean, AsyncAPI needs an object
		if (schema === true) return {}
		if (schema === false) return { not: {} }
		if (schema) return convertSchema(schema, isOpenAPI30) as AsyncAPISchema
	}

	const allSchemas: Record<string, AsyncAPISchema> = Object.create(null)
	for (const [name, value] of [
		...Object.entries(schemas),
		...Object.entries(components?.schemas ?? {})
	]) {
		const schema = toSchemaObject(value)
		if (schema) allSchemas[name] = schema
	}

	const channels: Record<string, unknown> = Object.create(null)
	const operations: Record<string, unknown> = {}

	for (const [address, item] of Object.entries(paths)) {
		const ws: OpenAPIV3.OperationObject | undefined = (item as any).ws
		if (!ws) continue

		const operationId = ws.operationId!.replace(/[^\w.-]/g, '_')

		let id = operationId
		for (let i = 2; id in channels; i++) id = operationId + i

		const parameters = (ws.parameters ?? [])
			.map((x) => resolveReference<OpenAPIV3.ParameterObject>(x))
			.filter((x) => x !== undefined)
		const messages: Record<string, unknown> = {}

		const addOperation = (
			action: 'send' | 'receive',
			sender: 'client' | 'server',
			payload?: AsyncAPISchema
		) => {
			const message = `${sender}Message`
			const name =
				payload && '$ref' in payload
					? payload.$ref.match(modelRefRegex)?.[1]
					: undefined
			const schema = name ? allSchemas[name] : payload
			const title = schema && 'title' in schema ? schema.title : undefined
			if (payload) messages[message] = { name, title, payload }

			operations[id + capitalize(action)] = {
				action,
				title: title ?? name,
				channel: { $ref: `#/channels/${id}` },
				messages: payload
					? [{ $ref: `#/channels/${id}/messages/${message}` }]
					: undefined,
				description: describeSecurity(ws.security ?? security),
				security: getSecurity(ws.security ?? security)
			}
		}

		const body = toSchemaObject(
			getContentSchema(resolveReference(ws.requestBody))
		)
		const response = toSchemaObject(
			getContentSchema(resolveReference(ws.responses?.['200']))
		)

		// Scalar hides a channel without an operation
		if (body || !response) addOperation('receive', 'client', body)
		if (response) addOperation('send', 'server', response)

		const channelParameters: Record<string, unknown> = {}
		for (const [, name] of address.matchAll(pathParamRegex))
			channelParameters[name] = {
				description: (
					parameters.find((x) => x.in === 'path' && x.name === name)
						?.schema as OpenAPIV3.SchemaObject | undefined
				)?.description
			}

		const query = getBinding(parameters, 'query', toSchemaObject)
		const headers = getBinding(parameters, 'header', toSchemaObject)

		channels[id] = {
			address,
			summary: ws.summary,
			description: ws.description,
			tags: ws.tags?.map((name) => ({ name })),
			messages,
			parameters: channelParameters,
			bindings: query || headers ? { ws: { query, headers } } : undefined
		}
	}

	const usedSchemas: Record<string, unknown> = Object.create(null)

	const collectSchemas = (value: unknown) => {
		for (const [, name] of JSON.stringify(value).matchAll(schemaRefRegex))
			if (name in allSchemas && !(name in usedSchemas)) {
				usedSchemas[name] = allSchemas[name]
				collectSchemas(allSchemas[name])
			}
	}

	collectSchemas(channels)

	const asyncServers: Record<string, unknown> = Object.create(null)
	for (const x of servers) {
		const server = parseServer(x)
		if (!server) continue

		const title = server.host + (server.pathname ?? '')
		const name = title.replace(/[^\w-]+/g, '-').replace(/^-|-$/g, '')

		let key = name
		for (let i = 2; key in asyncServers; i++) key = `${name}-${i}`

		asyncServers[key] = { title, ...server }
	}

	return {
		asyncapi: '3.0.0',
		info: {
			...info,
			license: license && { name: license.name, url: license.url },
			tags: tags?.filter(({ name }) =>
				Object.values(paths).some((item: any) =>
					item.ws?.tags?.includes(name)
				)
			)
		},
		servers: asyncServers,
		channels,
		operations,
		components: { schemas: usedSchemas, securitySchemes }
	}
}
