// A persistent AWS identity, not the mutable hostname. Only an unset selector
// addresses the original deployment: never silently normalize typos into it.
export function deployment(id?: string) {
  if (id !== undefined && (id.length > 40 || !/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(id))) {
    throw new Error('PI_ROAM_INSTANCE: use a lowercase slug starting with a letter (max 40 characters)');
  }
  const suffix = id === undefined ? '' : `-${id}`;
  const server = `pi-roam${suffix}`;
  return {
    stage: `live${suffix}`,
    preview: `preview${suffix}`,
    server,
    disk: `${server}-data`,
    backup: server,
    ownsBudget: id === undefined,
  };
}

// scripts/host.sh reads exactly the same selectors as the stack, without eval.
if (import.meta.main) {
  const { server, disk, backup } = deployment(process.env.PI_ROAM_INSTANCE);
  console.log(server, disk, backup);
}
