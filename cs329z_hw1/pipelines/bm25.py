from __future__ import annotations

from collections import Counter, defaultdict
import heapq
import math

from cs329z_hw1.tokenizer import tokenize

K1 = 1.5
B = 0.75


class BM25Index:
    def __init__(self, docs: list[str]) -> None:
        self.n_docs = len(docs)
        self.postings: dict[str, list[tuple[int, int]]] = defaultdict(list)
        doc_lengths: list[int] = [0] * self.n_docs
        total_len = 0

        # Single pass over corpus
        for doc_id, text in enumerate(docs):
            tokens = tokenize(text)
            dl = len(tokens)
            doc_lengths[doc_id] = dl
            total_len += dl
            if dl:
                for term, tf in Counter(tokens).items():
                    self.postings[term].append((doc_id, tf))

        self.avgdl = (total_len / self.n_docs) if self.n_docs > 0 else 0.0

        # Precompute per-document denominator base: k1 * (1 - b + b * |d| / avgdl)
        if self.avgdl > 0.0:
            inv_avgdl = B / self.avgdl
            base = 1.0 - B
            self.doc_norm = [K1 * (base + inv_avgdl * dl) for dl in doc_lengths]
        else:
            self.doc_norm = [0.0] * self.n_docs

        # Precompute Lucene IDF for every indexed term
        n = self.n_docs
        self.idf: dict[str, float] = {
            term: math.log((n - len(plist) + 0.5) / (len(plist) + 0.5) + 1.0)
            for term, plist in self.postings.items()
        }

    def search(self, query: str, k: int) -> list[tuple[int, float]]:
        if k <= 0 or self.n_docs == 0 or self.avgdl == 0.0:
            return []

        # Distinct query terms only (repeated terms in query count once)
        terms = set(tokenize(query))
        if not terms:
            return []

        scores: dict[int, float] = defaultdict(float)
        k1_plus_1 = K1 + 1.0
        doc_norm = self.doc_norm

        # Touch ONLY postings for terms that actually appear in the query
        for term in terms:
            plist = self.postings.get(term)
            if not plist:
                continue
            term_idf = self.idf[term]
            for doc_id, tf in plist:
                scores[doc_id] += term_idf * (tf * k1_plus_1) / (tf + doc_norm[doc_id])

        if not scores:
            return []

        # Top-k by score descending, ties broken by lower doc_id
        top = heapq.nsmallest(k, scores.items(), key=lambda pair: (-pair[1], pair[0]))
        return [(int(doc_id), float(score)) for doc_id, score in top]


def build_bm25(docs: list[str]) -> BM25Index:
    return BM25Index(docs)


def search_bm25(index: BM25Index, query: str, k: int) -> list[tuple[int, float]]:
    return index.search(query, k)