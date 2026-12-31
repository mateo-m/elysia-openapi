import { Elysia, t } from 'elysia'
import { websocket } from 'elysia/websocket'
import type { AnyElysia } from 'elysia/base'
import SwaggerParser from '@apidevtools/swagger-parser'
import { Parser, DiagnosticSeverity } from '@asyncapi/parser'
import { openapi } from '../src'
import type { ElysiaOpenAPIConfig, OpenAPIVersion } from '../src/types'

import { describe, expect, it, setDefaultTimeout } from 'bun:test'

// the first check loads the AsyncAPI parser, which can take over 5 seconds on a slow machine
setDefaultTimeout(30_000)

const createApp = (config?: ElysiaOpenAPIConfig<true, string>) =>
	new Elysia().use(websocket()).use(openapi({ asyncapi: true, ...config }))

const request = async (app: AnyElysia, path: string) => {
	await app.modules

	return app.handle(new Request(`http://localhost${path}`))
}

const getJson = (app: AnyElysia, path: string) =>
	request(app, path).then((x) => x.json())

const parser = new Parser()

const getAsyncAPI = async (app: AnyElysia, path = '/openapi/asyncapi/json') => {
	const document = await getJson(app, path)
	const { diagnostics } = await parser.parse(JSON.stringify(document))

	expect(
		diagnostics.filter((x) => x.severity === DiagnosticSeverity.Error)
	).toEqual([])

	return document
}

const getScalarConfig = async (app: AnyElysia, path = '/openapi') => {
	const html = await request(app, path).then((x) => x.text())
	const match = html.match(/data-configuration='([^']+)'/)

	expect(match).not.toBeNull()

	return JSON.parse(match![1].replaceAll('&quot;', '"'))
}

const message = () => {}

describe('AsyncAPI', () => {
	it('keeps WebSocket routes in the OpenAPI document by default', async () => {
		const app = new Elysia()
			.use(websocket())
			.use(openapi())
			.ws('/chat', { message })

		expect((await request(app, '/openapi/asyncapi/json')).status).toBe(404)

		const document = await getJson(app, '/openapi/json')
		expect(document.paths['/chat'].ws).toBeDefined()

		const config = await getScalarConfig(app)
		expect(config.url).toBe('openapi/json')
		expect(config.sources).toBeUndefined()
	})

	it('moves WebSocket routes from the OpenAPI document to the AsyncAPI document', async () => {
		const app = createApp()
			.get('/chat', () => 'hi')
			.ws('/chat', { message })
			.ws('/ticker', { message })

		const document = await getAsyncAPI(app)
		expect(Object.keys(document.channels)).toEqual(['wsChat', 'wsTicker'])

		const rest = await getJson(app, '/openapi/json')
		expect(Object.keys(rest.paths)).toEqual(['/chat'])
		expect(Object.keys(rest.paths['/chat'])).toEqual(['get'])
		await SwaggerParser.validate(rest)
	})

	it('documents the message of each direction as an operation', async () => {
		const app = createApp()
			.ws('/chat', {
				body: t.Object({ say: t.String() }),
				response: t.Object({ said: t.String() }),
				message
			})
			.ws('/plain', { message })
			.ws('/text', { response: t.String(), message })
			.ws('/in', { body: t.Object({ say: t.String() }), message })

		const { channels, operations } = await getAsyncAPI(app)

		expect(channels.wsChat.messages).toMatchObject({
			clientMessage: { payload: { properties: { say: {} } } },
			serverMessage: { payload: { properties: { said: {} } } }
		})
		expect(channels.wsPlain).toEqual({
			address: '/plain',
			messages: {},
			parameters: {}
		})
		expect(channels.wsText.messages).toEqual({
			serverMessage: { payload: { type: 'string' } }
		})
		expect(Object.keys(channels.wsIn.messages)).toEqual(['clientMessage'])
		expect(operations).toEqual({
			wsChatReceive: {
				action: 'receive',
				channel: { $ref: '#/channels/wsChat' },
				messages: [{ $ref: '#/channels/wsChat/messages/clientMessage' }]
			},
			wsChatSend: {
				action: 'send',
				channel: { $ref: '#/channels/wsChat' },
				messages: [{ $ref: '#/channels/wsChat/messages/serverMessage' }]
			},
			wsPlainReceive: {
				action: 'receive',
				channel: { $ref: '#/channels/wsPlain' }
			},
			wsTextSend: {
				action: 'send',
				channel: { $ref: '#/channels/wsText' },
				messages: [{ $ref: '#/channels/wsText/messages/serverMessage' }]
			},
			wsInReceive: {
				action: 'receive',
				channel: { $ref: '#/channels/wsIn' },
				messages: [{ $ref: '#/channels/wsIn/messages/clientMessage' }]
			}
		})
	})

	it('names each message and operation with the title of its schema', async () => {
		const app = createApp().ws('/chat', {
			body: t.Object({ say: t.String() }, { title: 'Chat message' }),
			response: t.Object({ said: t.String() }, { title: 'Chat reply' }),
			message
		})

		const document = await getAsyncAPI(app)

		expect(document.channels.wsChat.messages).toMatchObject({
			clientMessage: { title: 'Chat message' },
			serverMessage: { title: 'Chat reply' }
		})
		expect(document.operations.wsChatReceive.title).toBe('Chat message')
		expect(document.operations.wsChatSend.title).toBe('Chat reply')
	})

	it('names a message that uses a model by the model and its title', async () => {
		const app = createApp()
			.model({
				ChatMessage: t.Object(
					{ say: t.String() },
					{ title: 'Chat message' }
				),
				ChatReply: t.Object({ said: t.String() })
			})
			.ws('/chat', {
				body: 'ChatMessage',
				response: 'ChatReply',
				message
			})

		const { channels, operations } = await getAsyncAPI(app)

		expect(channels.wsChat.messages).toMatchObject({
			clientMessage: { name: 'ChatMessage', title: 'Chat message' },
			serverMessage: { name: 'ChatReply' }
		})
		expect(channels.wsChat.messages.serverMessage.title).toBeUndefined()
		expect(operations.wsChatReceive.title).toBe('Chat message')
		expect(operations.wsChatSend.title).toBe('ChatReply')
	})

	it('gives the same message schema with OpenAPI 3.0 and 3.1', async () => {
		const getPayload = async (openapiVersion: OpenAPIVersion) => {
			const app = createApp({ openapiVersion }).ws('/chat', {
				response: t.Object({ text: t.Nullable(t.String()) }),
				message
			})

			expect((await getJson(app, '/openapi/json')).openapi).toBe(
				openapiVersion
			)

			return (await getAsyncAPI(app)).channels.wsChat.messages
				.serverMessage.payload
		}

		const v31 = await getPayload('3.1.0')

		expect(await getPayload('3.0.3')).toEqual(v31)
		expect(v31.properties.text.type).toEqual(['string', 'null'])
	})

	it('turns path parameters into channel parameters', async () => {
		const app = createApp().ws('/user/:name/:tab?', {
			params: t.Object({
				name: t.String({ description: 'Name of the user' }),
				tab: t.Optional(t.String())
			}),
			message
		})

		const { channels } = await getAsyncAPI(app)

		expect(channels.wsUserByNameByTab.address).toBe('/user/{name}/{tab}')
		expect(channels.wsUserByNameByTab.parameters).toEqual({
			name: { description: 'Name of the user' },
			tab: {}
		})
		expect(channels.wsUserByName.address).toBe('/user/{name}')
		expect(channels.wsUserByName.parameters).toEqual({
			name: { description: 'Name of the user' }
		})
	})

	it('documents query and headers as WebSocket bindings', async () => {
		const app = createApp().ws('/chat', {
			query: t.Object({
				token: t.String(),
				since: t.Optional(t.String())
			}),
			headers: t.Object({ 'x-client': t.String() }),
			message
		})

		const { channels } = await getAsyncAPI(app)

		expect(channels.wsChat.bindings.ws).toEqual({
			query: {
				type: 'object',
				properties: {
					token: { type: 'string' },
					since: { type: 'string' }
				},
				required: ['token']
			},
			headers: {
				type: 'object',
				properties: { 'x-client': { type: 'string' } },
				required: ['x-client']
			}
		})
	})

	it('adds the schemas that a message references to components', async () => {
		const manual = { type: 'object' } as const
		const app = createApp({
			documentation: { components: { schemas: { Manual: manual } } }
		})
			.model({
				Author: t.Object({ name: t.String() }),
				Message: t.Object({ author: t.Ref('Author') }),
				Unused: t.Object({ id: t.String() }),
				toString: t.Object({ a: t.String() })
			})
			.get('/unused', { response: 'Unused' }, () => ({ id: '1' }))
			.ws('/chat', { response: 'Message', message })
			.ws('/manual', {
				response: t.Ref('#/components/schemas/Manual'),
				message
			})
			.ws('/proto', { response: 'toString', message })

		const { channels, components } = await getAsyncAPI(app)

		expect(channels.wsChat.messages.serverMessage.payload).toEqual({
			$ref: '#/components/schemas/Message'
		})
		expect(Object.keys(components.schemas)).toEqual([
			'Message',
			'Author',
			'Manual',
			'toString'
		])
		expect(components.schemas.Message.properties.author.$ref).toBe(
			'#/components/schemas/Author'
		)
		expect(components.schemas.Manual).toEqual(manual)
		expect(components.schemas.toString.properties.a.type).toBe('string')
	})

	it('adds the schema that a message references a part of', async () => {
		const Message = {
			type: 'object',
			properties: { text: { type: 'string' } }
		} as const
		const $ref = '#/components/schemas/Message/properties/text'
		const app = createApp({
			documentation: { components: { schemas: { Message } } }
		}).ws('/chat', { response: t.Ref($ref), message })

		const { channels, components } = await getAsyncAPI(app)

		expect(channels.wsChat.messages.serverMessage).toEqual({
			payload: { $ref }
		})
		expect(components.schemas).toEqual({ Message })
	})

	it.each(['3.0.3', '3.1.0'] as const)(
		'converts a documented schema that is a boolean with OpenAPI %s',
		async (openapiVersion) => {
			const app = createApp({
				openapiVersion,
				documentation: {
					components: {
						schemas: { Anything: true, Nothing: false } as any
					}
				}
			}).ws('/chat', {
				body: t.Ref('#/components/schemas/Nothing'),
				response: t.Ref('#/components/schemas/Anything'),
				message
			})

			expect((await getAsyncAPI(app)).components.schemas).toEqual({
				Nothing: { not: {} },
				Anything: {}
			})
			expect((await request(app, '/openapi/json')).status).toBe(200)
		}
	)

	it('converts the schemas in the detail of a route', async () => {
		const getContent = (schema: unknown) => ({
			description: '',
			content: { 'application/json': { schema } }
		})
		const app = createApp({ openapiVersion: '3.0.3' })
			.ws('/boolean', {
				detail: {
					requestBody: getContent(false),
					responses: { 200: getContent(true) }
				} as any,
				message
			})
			.ws('/limits', {
				detail: {
					parameters: [
						{
							in: 'query',
							name: 'room',
							schema: { type: 'string', nullable: true }
						}
					],
					responses: {
						200: getContent({
							type: 'number',
							minimum: 0,
							exclusiveMinimum: true,
							nullable: true
						})
					}
				} as any,
				message
			})

		const { channels } = await getAsyncAPI(app)

		expect(channels.wsBoolean.messages).toEqual({
			clientMessage: { payload: { not: {} } },
			serverMessage: { payload: {} }
		})
		expect(channels.wsLimits.messages.serverMessage.payload).toEqual({
			type: ['number', 'null'],
			exclusiveMinimum: 0
		})
		expect(channels.wsLimits.bindings.ws.query.properties).toEqual({
			room: { type: ['string', 'null'] }
		})
		expect((await request(app, '/openapi/json')).status).toBe(200)
	})

	it('follows the references in the detail of a route', async () => {
		const getContent = (schema: any) => ({
			description: '',
			content: { 'application/json': { schema } }
		})
		const app = createApp({
			documentation: {
				components: {
					schemas: { Text: { type: 'string' } },
					requestBodies: {
						Body: getContent({ $ref: '#/components/schemas/Text' })
					},
					responses: {
						Alias: { $ref: '#/components/responses/Reply' } as any,
						Reply: getContent({ type: 'number' }),
						Loop: { $ref: '#/components/responses/Loop' } as any
					},
					parameters: {
						Room: {
							in: 'query',
							name: 'room',
							required: true,
							schema: { type: 'string' }
						}
					}
				}
			}
		})
			.ws('/chat', {
				detail: {
					requestBody: { $ref: '#/components/requestBodies/Body' },
					responses: {
						200: { $ref: '#/components/responses/Alias' }
					},
					parameters: [{ $ref: '#/components/parameters/Room' }]
				},
				message
			})
			.ws('/unresolved', {
				detail: {
					requestBody: { $ref: '#/components/requestBodies/Missing' },
					responses: { 200: { $ref: '#/components/responses/Loop' } },
					parameters: [{ $ref: '#/components/parameters/Missing' }]
				},
				message
			})

		const { channels, components } = await getAsyncAPI(app)

		expect(channels.wsChat.messages).toEqual({
			clientMessage: {
				name: 'Text',
				payload: { $ref: '#/components/schemas/Text' }
			},
			serverMessage: { payload: { type: 'number' } }
		})
		expect(channels.wsChat.bindings.ws.query).toEqual({
			type: 'object',
			properties: { room: { type: 'string' } },
			required: ['room']
		})
		expect(components.schemas).toEqual({ Text: { type: 'string' } })
		expect(channels.wsUnresolved.messages).toEqual({})
	})

	it('ignores a reference to a schema that is not documented', async () => {
		const example = '#/components/schemas/toString'
		const app = createApp().ws('/chat', {
			response: t.String({ examples: [example] }),
			message
		})

		const { channels, components } = await getAsyncAPI(app)

		expect(channels.wsChat.messages.serverMessage.payload.examples).toEqual(
			[example]
		)
		expect(components.schemas).toEqual({})
	})

	it('ignores a documented schema that is undefined', async () => {
		const app = createApp({
			documentation: {
				components: { schemas: { Chat: undefined } as any }
			}
		})
			.model({ Chat: t.Object({ say: t.String() }) })
			.ws('/chat', { response: 'Chat', message })

		expect(
			(await getAsyncAPI(app)).components.schemas.Chat.properties
		).toEqual({ say: { type: 'string' } })
	})

	it('converts a discriminator to the name of its property', async () => {
		const discriminator = { propertyName: 'kind' }
		const Pet = {
			type: 'object' as const,
			required: ['kind'],
			properties: { kind: { type: 'string' as const } },
			discriminator
		}
		const app = createApp({
			documentation: { components: { schemas: { Pet } } }
		}).ws('/pet', {
			body: t.Object({ kind: t.String() }, { discriminator }),
			response: t.Ref('#/components/schemas/Pet'),
			message
		})

		const { channels, components } = await getAsyncAPI(app)

		expect(
			channels.wsPet.messages.clientMessage.payload.discriminator
		).toBe('kind')
		expect(components.schemas.Pet).toEqual({
			...Pet,
			discriminator: 'kind'
		})
		expect(
			(await getJson(app, '/openapi/json')).components.schemas.Pet
		).toEqual(Pet)
	})

	it('keeps the values in a schema that look like a keyword', async () => {
		const value = {
			discriminator: { propertyName: 'kind' },
			nullable: true
		}
		const Values = {
			type: 'object',
			const: value,
			enum: [value],
			default: value,
			examples: [value],
			example: value,
			properties: {
				discriminator: {
					type: 'object',
					properties: { propertyName: { type: 'string' } }
				}
			}
		} as any
		const app = createApp({
			openapiVersion: '3.0.3',
			documentation: { components: { schemas: { Values } } }
		}).ws('/chat', {
			response: t.Ref('#/components/schemas/Values'),
			message
		})

		expect((await getAsyncAPI(app)).components.schemas.Values).toEqual(
			Values
		)
	})

	it.each(['3.0.3', '3.1.0'] as const)(
		'documents a null message with OpenAPI %s',
		async (openapiVersion) => {
			const app = createApp({ openapiVersion })
				.model({ Nothing: t.Null() })
				.ws('/null', { response: t.Null(), message })
				.ws('/model', { response: 'Nothing', message })
				.ws('/void', { response: t.Void(), message })

			const { channels, operations } = await getAsyncAPI(app)

			expect(channels.wsNull.messages.serverMessage.payload.type).toBe(
				'null'
			)
			expect(channels.wsModel.messages.serverMessage.name).toBe('Nothing')
			expect(channels.wsVoid.messages).toEqual({})
			expect(Object.keys(operations)).toEqual([
				'wsNullSend',
				'wsModelSend',
				'wsVoidReceive'
			])
		}
	)

	it('keeps a null HTTP response without content', async () => {
		const app = createApp().get('/null', { response: t.Null() }, () => null)

		const { paths } = await getJson(app, '/openapi/json')

		expect(paths['/null'].get.responses['200'].content).toBeUndefined()
	})

	it('keeps each route when operation ids collide', async () => {
		const app = createApp()
			.ws('/a-b', { response: t.String(), message })
			.ws('/A-b', { response: t.String(), message })
			.ws('/c', { detail: { operationId: 'my/chat' }, message })
			.ws('/d', { detail: { operationId: 'my/chat' }, message })
			.ws('/e', { detail: { operationId: 'toString' }, message })

		const { channels, operations } = await getAsyncAPI(app)

		expect(
			Object.entries(channels).map(([id, channel]: any) => [
				id,
				channel.address
			])
		).toEqual([
			['wsA-b', '/a-b'],
			['wsA-b2', '/A-b'],
			['my_chat', '/c'],
			['my_chat2', '/d'],
			['toString', '/e']
		])
		expect(operations['wsA-b2Send']).toMatchObject({
			channel: { $ref: '#/channels/wsA-b2' },
			messages: [{ $ref: '#/channels/wsA-b2/messages/serverMessage' }]
		})
	})

	it('converts each server URL', async () => {
		const variables = { region: { default: 'eu' } }
		const { servers } = await getAsyncAPI(
			createApp({
				documentation: {
					servers: [
						{
							url: 'https://api.example.com:8443/v1',
							description: 'Live'
						},
						{ url: 'http://localhost:3000' },
						{ url: 'https://example.com/' },
						{ url: '/relative' },
						{ url: 'wss://{region}.example.com', variables },
						{ url: 'http://example.com', description: 'Insecure' }
					]
				}
			}).ws('/chat', { message })
		)

		expect(servers).toEqual({
			'api-example-com-8443-v1': {
				title: 'api.example.com:8443/v1',
				host: 'api.example.com:8443',
				protocol: 'wss',
				pathname: '/v1',
				description: 'Live'
			},
			'localhost-3000': {
				title: 'localhost:3000',
				host: 'localhost:3000',
				protocol: 'ws'
			},
			'example-com': {
				title: 'example.com',
				host: 'example.com',
				protocol: 'wss'
			},
			'region-example-com': {
				title: '{region}.example.com',
				host: '{region}.example.com',
				protocol: 'wss',
				variables
			},
			'example-com-2': {
				title: 'example.com',
				host: 'example.com',
				protocol: 'ws',
				description: 'Insecure'
			}
		})
	})

	it('follows the documentation info and the tags of WebSocket routes', async () => {
		const app = createApp({
			documentation: {
				info: {
					title: 'Chat',
					version: '1.0.0',
					summary: 'OpenAPI only'
				},
				tags: [
					{ name: 'chat', description: 'Chat rooms' },
					{ name: 'http' }
				]
			}
		})
			.get('/users', { detail: { tags: ['http'] } }, () => 'hi')
			.ws('/chat', {
				detail: {
					summary: 'Chat',
					description: 'Talk to the room',
					tags: ['chat']
				},
				message
			})

		const { info, channels } = await getAsyncAPI(app)

		expect(info).toEqual({
			title: 'Chat',
			description: 'Development documentation',
			version: '1.0.0',
			tags: [{ name: 'chat', description: 'Chat rooms' }]
		})
		expect(channels.wsChat).toMatchObject({
			summary: 'Chat',
			description: 'Talk to the room',
			tags: [{ name: 'chat' }]
		})
	})

	it.each([
		[{ name: 'MIT', identifier: 'MIT' }, { name: 'MIT' }],
		[
			{ name: 'MIT', url: 'https://opensource.org/license/mit' },
			{ name: 'MIT', url: 'https://opensource.org/license/mit' }
		]
	])('converts the license %o', async (license, expected) => {
		const app = createApp({
			documentation: {
				info: { title: 'Chat', version: '1.0.0', license }
			}
		}).ws('/chat', { message })

		expect((await getAsyncAPI(app)).info.license).toEqual(expected)
	})

	it('converts the security schemes and the security of each route', async () => {
		const app = createApp({
			documentation: {
				security: [{ session: [] }],
				components: {
					securitySchemes: {
						session: {
							type: 'apiKey',
							in: 'cookie',
							name: 'session'
						},
						bearer: { type: 'http', scheme: 'bearer' },
						oauth: {
							type: 'oauth2',
							flows: {
								implicit: {
									authorizationUrl:
										'https://example.com/auth',
									scopes: { read: 'Read messages' }
								}
							}
						}
					}
				}
			}
		})
			.ws('/chat', { message })
			.ws('/admin', {
				detail: { security: [{ bearer: [] }, { unknown: [] }] },
				message
			})
			.ws('/public', { detail: { security: [] }, message })

		const { operations, components } = await getAsyncAPI(app)

		expect(operations.wsChatReceive.security).toEqual([
			{ $ref: '#/components/securitySchemes/session' }
		])
		expect(operations.wsAdminReceive.security).toEqual([
			{ $ref: '#/components/securitySchemes/bearer' }
		])
		expect(operations.wsPublicReceive.security).toEqual([])
		expect(components.securitySchemes).toEqual({
			session: { type: 'httpApiKey', in: 'cookie', name: 'session' },
			bearer: { type: 'http', scheme: 'bearer' },
			oauth: {
				type: 'oauth2',
				flows: {
					implicit: {
						authorizationUrl: 'https://example.com/auth',
						availableScopes: { read: 'Read messages' }
					}
				}
			}
		})
	})

	it('keeps the scopes that a route needs', async () => {
		const oidc = {
			type: 'openIdConnect',
			openIdConnectUrl: 'https://example.com/oidc'
		} as const
		const app = createApp({
			documentation: {
				components: {
					securitySchemes: {
						oauth: {
							type: 'oauth2',
							flows: {
								implicit: {
									authorizationUrl:
										'https://example.com/auth',
									scopes: { read: 'Read', write: 'Write' }
								}
							}
						},
						oidc,
						bearer: { type: 'http', scheme: 'bearer' }
					}
				}
			}
		}).ws('/chat', {
			detail: {
				security: [
					{ oauth: ['read'] },
					{ oidc: ['chat'] },
					{ bearer: ['admin'] },
					{ oauth: [] }
				]
			},
			message
		})

		const { operations, components } = await getAsyncAPI(app)

		expect(operations.wsChatReceive.security).toEqual([
			{ ...components.securitySchemes.oauth, scopes: ['read'] },
			{ ...oidc, scopes: ['chat'] },
			{ $ref: '#/components/securitySchemes/bearer' },
			{ $ref: '#/components/securitySchemes/oauth' }
		])
		expect(components.securitySchemes.oauth.scopes).toBeUndefined()
	})

	it('keeps the scopes of a route that uses a reference to a scheme', async () => {
		const oidc = {
			type: 'openIdConnect',
			openIdConnectUrl: 'https://example.com/oidc'
		} as const
		const $ref = '#/components/securitySchemes/oidc'
		const app = createApp({
			documentation: {
				components: { securitySchemes: { oidc, alias: { $ref } } }
			}
		}).ws('/chat', {
			detail: { security: [{ alias: ['read'] }, { alias: [] }] },
			message
		})

		const { operations } = await getAsyncAPI(app)

		expect(operations.wsChatReceive.security).toEqual([
			{ ...oidc, scopes: ['read'] },
			{ $ref: '#/components/securitySchemes/alias' }
		])
	})

	it('ignores a loop of references between schemes', async () => {
		const app = createApp({
			documentation: {
				components: {
					securitySchemes: {
						a: { $ref: '#/components/securitySchemes/b' },
						b: { $ref: '#/components/securitySchemes/a' }
					}
				}
			}
		}).ws('/chat', { detail: { security: [{ a: ['read'] }] }, message })

		const { operations } = await getJson(app, '/openapi/asyncapi/json')

		expect(operations.wsChatReceive.security).toEqual([
			{ $ref: '#/components/securitySchemes/a' }
		])
	})

	it('describes security that AsyncAPI has no field for', async () => {
		const app = createApp({
			documentation: {
				components: {
					securitySchemes: {
						bearer: { type: 'http', scheme: 'bearer' },
						session: {
							type: 'apiKey',
							in: 'cookie',
							name: 'session'
						}
					}
				}
			}
		})
			.ws('/both', {
				detail: { security: [{ bearer: [], session: [] }] },
				message
			})
			.ws('/optional', {
				detail: { security: [{ bearer: [] }, {}] },
				message
			})
			.ws('/either', {
				detail: { security: [{ bearer: [] }, { session: [] }] },
				message
			})

		const { operations } = await getAsyncAPI(app)
		const bearer = { $ref: '#/components/securitySchemes/bearer' }
		const session = { $ref: '#/components/securitySchemes/session' }

		expect(operations.wsBothReceive).toMatchObject({
			description: 'Authentication: `bearer` and `session`',
			security: [bearer, session]
		})
		expect(operations.wsOptionalReceive).toMatchObject({
			description: 'Authentication: `bearer`, or none',
			security: []
		})
		expect(operations.wsEitherReceive.description).toBeUndefined()
		expect(operations.wsEitherReceive.security).toEqual([bearer, session])
	})

	it('converts the OpenAPI 3.0 schemas from the documentation', async () => {
		const Manual = {
			type: 'object',
			properties: {
				nullable: { type: 'string', nullable: true },
				list: {
					type: 'array',
					items: { type: 'number', nullable: true }
				},
				above: { type: 'number', minimum: 0, exclusiveMinimum: true },
				below: { type: 'number', maximum: 9, exclusiveMaximum: false },
				either: {
					title: 'Either',
					oneOf: [{ type: 'string' }, { type: 'number' }],
					nullable: true
				}
			},
			example: { nullable: true }
		} as any
		const getApp = (openapiVersion: OpenAPIVersion, schema: object) =>
			createApp({
				openapiVersion,
				documentation: { components: { schemas: { Manual: schema } } }
			}).ws('/chat', {
				response: t.Ref('#/components/schemas/Manual'),
				message
			})

		const app = getApp('3.0.3', Manual)
		const { components } = await getAsyncAPI(app)

		expect(components.schemas.Manual).toEqual({
			type: 'object',
			properties: {
				nullable: { type: ['string', 'null'] },
				list: { type: 'array', items: { type: ['number', 'null'] } },
				above: { type: 'number', exclusiveMinimum: 0 },
				below: { type: 'number', maximum: 9 },
				either: {
					title: 'Either',
					anyOf: [
						{
							title: 'Either',
							oneOf: [{ type: 'string' }, { type: 'number' }]
						},
						{ type: 'null' }
					]
				}
			},
			example: { nullable: true }
		})
		expect(
			(await getJson(app, '/openapi/json')).components.schemas.Manual
		).toEqual(Manual)

		const v31 = { type: ['string', 'null'] }
		expect(
			(await getAsyncAPI(getApp('3.1.0', v31))).components.schemas.Manual
		).toEqual(v31)
	})

	it('converts a mutualTLS scheme to X509', async () => {
		const app = createApp({
			documentation: {
				components: {
					securitySchemes: {
						// `openapi-types` has no `mutualTLS`
						certificate: {
							type: 'mutualTLS',
							description: 'Client certificate'
						} as any
					}
				}
			}
		}).ws('/chat', { message })

		expect((await getAsyncAPI(app)).components.securitySchemes).toEqual({
			certificate: { type: 'X509', description: 'Client certificate' }
		})
	})

	it.each(['3.0.3', '3.1.0'] as const)(
		'follows hide and exclude with OpenAPI %s',
		async (openapiVersion) => {
			const app = createApp({
				openapiVersion,
				exclude: { paths: ['/excluded'], tags: ['internal'] }
			})
				.ws('/shown', { message })
				.ws('/hidden', { detail: { hide: true }, message })
				.ws('/excluded', { message })
				.ws('/internal', { detail: { tags: ['internal'] }, message })

			expect(Object.keys((await getAsyncAPI(app)).channels)).toEqual([
				'wsShown'
			])

			const noWebSocket = createApp({
				openapiVersion,
				exclude: { methods: ['WS'] }
			}).ws('/chat', { message })

			expect((await getAsyncAPI(noWebSocket)).channels).toEqual({})
		}
	)

	it.each([
		[
			'/openapi',
			'/openapi',
			'openapi/json',
			'openapi/asyncapi/json',
			undefined
		],
		['/openapi', '/openapi/', 'json', 'asyncapi/json', undefined],
		['/docs/v1', '/docs/v1', 'v1/json', 'v1/asyncapi/json', undefined],
		['/docs/v1', '/docs/v1/', 'json', 'asyncapi/json', undefined],
		['docs', '/docs/', 'json', 'asyncapi/json', undefined],
		['/docs/', '/docs', 'docs/json', 'docs/asyncapi/json', undefined],
		['/docs/', '/docs/', '../spec.json', 'asyncapi/json', 'spec.json']
	])(
		'shows both documents in Scalar, OpenAPI first, at path %s on page %s',
		async (path, page, http, webSocket, specPath) => {
			const app = createApp({ path, specPath }).ws('/chat', { message })

			const config = await getScalarConfig(app, page)

			expect(config.url).toBeUndefined()
			expect(config.sources).toEqual([
				{ title: 'HTTP', url: http },
				{ title: 'WebSocket', url: webSocket }
			])

			const getPathname = (url: string) =>
				new URL(url, `http://localhost${page}`).pathname

			expect(
				(await getJson(app, getPathname(http))).openapi
			).toBeDefined()
			expect(
				(await getAsyncAPI(app, getPathname(webSocket))).channels.wsChat
			).toBeDefined()
		}
	)

	it('keeps the Scalar documents that the user sets', async () => {
		const getConfig = (config: ElysiaOpenAPIConfig<true, string>) =>
			getScalarConfig(createApp(config).ws('/chat', { message }))

		const withUrl = await getConfig({ scalar: { url: '/my.json' } })
		expect(withUrl.url).toBe('/my.json')
		expect(withUrl.sources).toBeUndefined()

		const sources = [{ url: '/my.json' }]
		const withSources = await getConfig({ scalar: { sources } as object })
		expect(withSources.url).toBeUndefined()
		expect(withSources.sources).toEqual(sources)

		const embedded = await getConfig({ embedSpec: true })
		expect(embedded.sources).toBeUndefined()
		expect(JSON.parse(embedded.content).paths).toEqual({})
	})

	it('shows the OpenAPI document only in Swagger UI', async () => {
		const app = createApp({ provider: 'swagger-ui' }).ws('/chat', {
			message
		})

		const html = await request(app, '/openapi').then((x) => x.text())
		expect(html).toContain('"url":"openapi/json"')
		expect(html).not.toContain('asyncapi')

		expect((await getAsyncAPI(app)).channels.wsChat).toBeDefined()
		expect((await getJson(app, '/openapi/json')).paths).toEqual({})
	})
})
