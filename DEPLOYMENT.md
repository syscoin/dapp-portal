# Deploying zkSYS Portal

## Syscoin

The live Portal is deployed manually. Merging into `main` in `syscoin/dapp-portal` does not replace the running container.

- On pull requests, the [feature workflow](.github/workflows/feature.yml) runs lint and generates the static site. It skips the Firebase preview step.
- On pull requests and pushes to `main`, [Node runtime](.github/workflows/node-runtime.yml) runs `npm run test:syscoin`, builds both Docker images and checks Node 26 in each. It does not publish the images.

Use [Dockerfile.ssr](Dockerfile.ssr) for the live Nuxt server and [Dockerfile](Dockerfile) for the static site. Build with `docker build --pull` and preserve the existing public build inputs and runtime configuration. See [Manual Node deployment](README.md#manual-node-deployment).

## Matter Labs upstream only

The inherited workflows restrict publishing and Firebase deployments to `matter-labs/dapp-portal`.

- The [feature workflow](.github/workflows/feature.yml) requests a seven-day preview for pull requests.
- [Publish Release](.github/workflows/release.yml) runs `semantic-release`. Docker publication and staging deployment require a push to `main` and a nonempty release version.
- Maintainers can manually [preview a release](.github/workflows/version.yml) for seven days or [deploy a release tag to production](.github/workflows/production.yml).
