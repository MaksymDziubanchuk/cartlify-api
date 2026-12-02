# Hook of zap-baseline.py (CI — DAST): before the spider, ZAP takes the routes of the API from its
# OpenAPI document, so the passive rules see the answers of the API and not only the Swagger page.
# The import sends one request to each operation, without a login: the app of the scan runs on the
# throwaway test database of the runner, never on dev or prod
from urllib.parse import urlparse


def zap_started(zap, target):
    site = urlparse(target)
    answer = zap.openapi.import_url(f'{site.scheme}://{site.netloc}/documentation/json', site.netloc)
    # an import that took no route would leave the scan with the Swagger page only
    urls = zap.core.urls()
    if len(urls) < 50:
        raise RuntimeError(f'the OpenAPI import took {len(urls)} urls: {answer}')
    print(f'OpenAPI import: {len(urls)} urls')
