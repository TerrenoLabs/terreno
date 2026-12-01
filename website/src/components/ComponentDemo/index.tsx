import useDocusaurusContext from "@docusaurus/useDocusaurusContext";
import {type ReactElement, useEffect, useState} from "react";

import {
  DEMO_PRODUCTION_URL,
  DEMO_VERSIONS_URL,
  type DemoEmbedConfig,
  type DemoVersionManifest,
  demoEmbedUrls,
  fetchDemoVersionManifest,
  resolveDemoBaseUrl,
} from "../../demoEmbedUrl";

interface ComponentDemoProps {
  name: string;
  height?: number;
}

// Every embed on a page shares one manifest request.
const manifestRequests = new Map<string, Promise<DemoVersionManifest | null>>();

const loadManifest = (url: string): Promise<DemoVersionManifest | null> => {
  let request = manifestRequests.get(url);
  if (!request) {
    request = fetchDemoVersionManifest({fetchImpl: (target) => fetch(target), url});
    manifestRequests.set(url, request);
  }
  return request;
};

const ComponentDemo = ({name, height = 420}: ComponentDemoProps): ReactElement => {
  const {siteConfig} = useDocusaurusContext();
  const demoEmbed = siteConfig.customFields?.demoEmbed as DemoEmbedConfig | undefined;
  const [baseUrl, setBaseUrl] = useState<string>(demoEmbed?.baseUrl ?? DEMO_PRODUCTION_URL);

  // Archived docs are built once at release, so re-check the live manifest: a major frozen after
  // the build moves to its v<major> alias. On failure the build-time URL stays.
  useEffect(() => {
    if (!demoEmbed) {
      return;
    }
    let isActive = true;
    void loadManifest(demoEmbed.versionsUrl ?? DEMO_VERSIONS_URL).then((manifest) => {
      if (!isActive || !manifest) {
        return;
      }
      setBaseUrl(
        resolveDemoBaseUrl({
          docsMajor: demoEmbed.docsMajor,
          manifest,
          productionUrl: demoEmbed.productionUrl,
        })
      );
    });
    return (): void => {
      isActive = false;
    };
  }, [demoEmbed]);

  const {embedSrc, playgroundHref} = demoEmbedUrls({baseUrl, name});

  return (
    <div className="component-demo">
      <iframe
        className="component-demo__frame"
        height={height}
        loading="lazy"
        src={embedSrc}
        title={`${name} live demo`}
      />
      <div className="component-demo__footer">
        <span>Live preview from the Terreno component demo</span>
        <a href={playgroundHref} rel="noopener noreferrer" target="_blank">
          Open in playground ↗
        </a>
      </div>
    </div>
  );
};

export default ComponentDemo;
