---
layout: home

title: MongoCamp
titleTemplate: MongoDB over REST for Nuxt and Node

hero:
  name: MongoCamp
  text: MongoDB over REST, in your Nuxt app or standalone
  tagline: A TypeScript REST server for MongoDB on Nitro 3. Embed it in your Nuxt app through the module, or run it standalone. With a typed client and composables.
  image:
    src: /logo-nuxt.svg
    alt: MongoCamp Nuxt
  actions:
    - theme: brand
      text: Get Started
      link: /guide/getting-started
    - theme: alt
      text: Tutorial
      link: /tutorial/
    - theme: alt
      text: What is MongoCamp?
      link: /guide/
    - theme: alt
      text: REST API
      link: /api/

features:
  - icon: 🧩
    title: Embedded or external
    details: Serve the MongoCamp API from the Nitro of your Nuxt application, or use the module as a client for a server that runs somewhere else.
  - icon: 🔐
    title: Users, roles and grants
    details: Token, API key and Basic auth, with grants per collection and bucket. Session handling and token refresh come with the composables.
  - icon: 🔎
    title: Documents, filters, aggregation
    details: CRUD, Lucene filters, aggregation pipelines, cursor paging, import and export, indexes and GridFS files, all over one OpenAPI contract.
  - icon: 🧬
    title: Typed documents
    details: Relaxed Extended JSON keeps ObjectIds, dates, decimals and big integers intact between server and client. Helpers convert them for you.
  - icon: 🪝
    title: Events and jobs
    details: Listen to typed events (document updates, logins, jobs) and run your own cron jobs from your application code.
  - icon: 🐳
    title: Standalone image
    details: The same server without Nuxt as a small distroless Docker image, configured entirely by environment variables.
---
