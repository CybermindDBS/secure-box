/**
 * Words that may have email addresses in them ("Signed in · you@example.com"). An address stays
 * in one piece when a line has room for it, and breaks before its @ when none has: never mid-word.
 */
export function WithAddress({ text }) {
  const [, before, name, domain, after] = /^(.*?)([^\s@]+)(@\S+)(.*)$/.exec(text || '') || [];
  if (!name) return text;
  return (
    <>
      {before}
      <span className="address">
        {name}
        <wbr />
        {domain}
      </span>
      <WithAddress text={after} />
    </>
  );
}
