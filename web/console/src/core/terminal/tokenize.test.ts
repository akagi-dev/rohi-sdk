import { describe, expect, it } from "vitest";
import { ParseError, tokenize, tokenizeForCompletion } from "./tokenize";

describe("tokenize", () => {
  it.each<[string, string[]]>([
    ["", []],
    [" \t ", []],
    ["  status \t wireless ", ["status", "wireless"]],
    ["a='b  c' d", ["a=b  c", "d"]],
    [String.raw`'a\b"c'`, [String.raw`a\b"c`]],
    [String.raw`"a \"b\" \\ \n 'c'"`, [String.raw`a "b" \ \n 'c'`]],
    [String.raw`a\ b \"c \\`, ["a b", '"c', "\\"]],
    [`pre"mid"'post'`, ["premidpost"]],
    [`'' a=""`, ["", "a="]],
    ["$HOME *.log ~ `x` #y", ["$HOME", "*.log", "~", "`x`", "#y"]],
    [String.raw`'|' ">" \; "a&b"`, ["|", ">", ";", "a&b"]],
  ])("%s", (line, words) => {
    expect(tokenize(line)).toEqual(words);
  });

  it.each(["a | b", "a > b", "a < b", "a; b", "a && b", "url=http://h/?a=1&b=2"])("refuses shell syntax: %s", (line) => {
    expect(() => tokenize(line)).toThrow(ParseError);
    expect(() => tokenize(line)).toThrow(/not a shell/);
  });

  it.each(["a 'b", 'a "b', String.raw`"a\"`, "a\\"])("refuses an unfinished word: %s", (line) => {
    expect(() => tokenize(line)).toThrow(ParseError);
  });
});

describe("tokenizeForCompletion", () => {
  it.each<[string, string[], boolean, number]>([
    ["", [], true, 0],
    ["sta", ["sta"], false, 0],
    ["status ", ["status"], true, 7],
    ["status wi", ["status", "wi"], false, 7],
    ["config 'my se", ["config", "my se"], false, 7],
    ["config 'my ", ["config", "my "], false, 7],
    ["config 'a' ", ["config", "a"], true, 11],
    ["a\\ ", ["a "], false, 0],
    ["a\\", ["a"], false, 0],
    ["a | b", ["a", "|", "b"], false, 4],
  ])("%j", (line, words, newWord, from) => {
    expect(tokenizeForCompletion(line)).toEqual({ words, newWord, from });
  });
});
