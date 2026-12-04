"use client";

import dynamic from "next/dynamic";

const ClientWebVitalsReporter = dynamic(() => import("./WebVitalsReporter"), {
  ssr: false
});

export default ClientWebVitalsReporter;
