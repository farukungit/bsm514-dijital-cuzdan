# 1) Derleme: TypeScript → JavaScript (bağımlılık yok)
FROM node:22-alpine AS build
WORKDIR /fn
COPY tsconfig.base.json /tsconfig.base.json
COPY functions/fraud-check/package.json functions/fraud-check/tsconfig.json ./
RUN sed -i 's#../../tsconfig.base.json#/tsconfig.base.json#' tsconfig.json && npm install --no-save typescript@5.7 >/dev/null
COPY functions/fraud-check/src ./src
RUN npx tsc -p tsconfig.json

# 2) Çalışma: AWS'nin resmi Lambda Node.js 22 imajı (Runtime Interface Emulator dahil).
#    Aynı imaj ECR'a gönderilip AWS Lambda'da "container image function" olarak çalıştırılabilir.
FROM public.ecr.aws/lambda/nodejs:22
COPY --from=build /fn/dist/ ${LAMBDA_TASK_ROOT}/
COPY functions/fraud-check/package.json ${LAMBDA_TASK_ROOT}/package.json
CMD ["handler.handler"]
